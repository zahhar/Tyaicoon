# SPDX-License-Identifier: GPL-3.0-or-later
"""Opening shots (docs/evidence/massing-draw/REPORT.md, "Opening sequence"): for a built tiled area, propose
several opening shots for the game's intro (game/src/intro.js) from data the scene already has, score them by stated
rules, and write the accepted ones, with their status, to the scene's experience block plus one small opening
package per shot.

    ./city municipal opening AREA_DIR [--config CITY_OR_AREA] [--massing INDEX] [--count 5] [--write] [--report OUT.json]

A candidate is a scene landmark with its own model (an architecture entry in a leaf tile near the landmark).
Cameras tried per candidate: five headings (0, +-35, +-70 degrees from the side away from the configured city
centre) x four eye angles (-4, 0, 5, 11 degrees over the landmark's top, seen from it), at the distance that puts
the landmark with its own ground (from the lowest ground within 180 m to its top: a hill counts) at 35 % of the
frame height (42 degree field of view; 150-1500 m), aimed at 70 % of that height. Eyes inside the ground are skipped.
Scores of a camera, each 0..1 (the rules):
  recognition  0.6 x preference (the "prefer" list, first = 1, falling by 0.15 per place; 0.3 when not listed)
               + 0.4 x min(1, model height / 40 m)
  in_frame     1 when the landmark with its ground is 25-45 % of the frame height (FRAME), falling outside
  behind       what stands behind its silhouette: 1 sky (the ray over its top clears the ground and every building
               for 3 km), 0.6 a hill or the far ground, 0 a building within 400 m
  city_behind  massing objects in a 40 degree wedge 0.3-3 km beyond the landmark (min(1, n / 6000)), only when the
               eye looks down at its foot
  clear_view   share of 24 samples on the lines from the eye to the landmark's middle and top with no building
               (modelled buildings count with their models' height) and no tree crown above them
  sun_side     1 when the sun at the default hour is within 70 degrees of the view's back (the visible side is
               lit), 0.6 within 110, else 0.2; night: 1 lit surfaces in the model, 0.6 street lights within 80 m,
               else 0.2; light = the mean of the two
  total        0.2 recognition + 0.2 in_frame + 0.2 behind + 0.15 city + 0.15 clear + 0.1 light; the best camera
Pull-out: to experience.home; longer than PULL_MAX_M (2 km) the shot gets its own home view (the game's 900 m,
55 degree framing on the landmark).
Status: "proposed" when in frame, clear view >= 0.8, behind >= 0.6 and total >= 0.62; else "rejected" with the
first failing rule. The list is the project's to approve; the game plays "proposed" or "approved" shots.

The opening package (opening-<id>-<sha>.json, beside scene.json, version 2) is what the page asks for first: a
cut of the landmark's own leaf tile within 170 m (terrain lattice and lidar detail, the landmark's architecture and
target buildings, ground cover, paths, trees and street lights), which the game builds with its tile builder so the
landmark stands on its hill as in play, and the massing chunks the shot sees.
"""

from . import city_defaults as defaults
import hashlib
import json
import math
from pathlib import Path

import numpy as np

from .context import ROOT, write_json
from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon

VERSION = 1


def load(path):
    return json.loads(Path(path).read_text())


class Frame:
    """Local metres east / north of an origin (equirectangular, as the tiles)."""

    def __init__(self, lon, lat):
        self.lon, self.lat = lon, lat
        self.kx, self.ky = metres_per_degree_lon(lat), METRES_PER_DEGREE_LAT

    def xy(self, lon, lat):
        return ((lon - self.lon) * self.kx, (lat - self.lat) * self.ky)

    def lonlat(self, x, y):
        return (self.lon + x / self.kx, self.lat + y / self.ky)


class Tiles:
    def __init__(self, area):
        self.area = Path(area)
        self.scene = load(self.area / "scene.json")
        self.entries = [t for t in self.scene.get("tiles", []) if not t.get("parent")]
        self.cache = {}

    def at(self, lon, lat):
        for t in self.entries:
            w, s, e, n = t["bbox"]
            if w <= lon <= e and s <= lat <= n:
                return t
        return None

    def near(self, lon, lat, metres):
        dlat, dlon = metres / METRES_PER_DEGREE_LAT, metres / metres_per_degree_lon(lat)
        return [
            t
            for t in self.entries
            if t["bbox"][0] - dlon <= lon <= t["bbox"][2] + dlon
            and t["bbox"][1] - dlat <= lat <= t["bbox"][3] + dlat
        ]

    def data(self, entry):
        if entry["file"] not in self.cache:
            self.cache[entry["file"]] = load(self.area / entry["file"])
        return self.cache[entry["file"]]

    def ground(self, lon, lat):
        entry = self.at(lon, lat)
        if not entry:
            return None
        t = self.data(entry).get("terrain")
        if not t:
            return None
        w, s, e, n = t["bbox"]
        c = min(t["columns"] - 1, max(0, round((lon - w) / (e - w) * (t["columns"] - 1))))
        r = min(t["rows"] - 1, max(0, round((n - lat) / (n - s) * (t["rows"] - 1))))  # row 0 is north
        return t["elevations"][r * t["columns"] + c]


def part_top(part):
    kind = part["kind"]
    if kind == "mesh":
        return max(v[1] for v in part["vertices"])
    if kind == "beam":
        return max(part["start"][1], part["end"][1])
    if kind in ("box", "sphere"):
        return part.get("center", [0, 0, 0])[1] + part["size"][1] / 2
    if kind == "cylinder":
        return part.get("center", [0, 0, 0])[1] + part["height"] / 2
    return part.get("center", [0, 0, 0])[1] + part.get("height", 0)


def model_of(tiles, landmark):
    """The architecture entry nearest the landmark (within 90 m of its point), from the leaf tiles around it."""
    best = None
    frame = Frame(landmark["lon"], landmark["lat"])
    for entry in tiles.near(landmark["lon"], landmark["lat"], 150):
        for spec in tiles.data(entry).get("architecture", []):
            x, y = frame.xy(*spec["origin"])
            d = math.hypot(x, y)
            if d <= 90 and (best is None or d < best[0]):
                best = (d, spec)
    return best[1] if best else None


def footprints(tiles, lon, lat, radius, frame):
    """Buildings around a point: (polygon in local metres, absolute top)."""
    out = []
    for entry in tiles.near(lon, lat, radius):
        # A building with its own model stands as tall as the model, not as its footprint's height attribute.
        modelled = {
            a["target"]: max((part_top(p) for p in a["parts"]), default=0)
            for a in tiles.data(entry).get("architecture", [])
        }
        for b in tiles.data(entry).get("buildings", []):
            geometry = b.get("geometry") or {}
            if geometry.get("type") != "Polygon":
                continue
            ring = geometry["coordinates"][0]
            cx = sum(p[0] for p in ring) / len(ring)
            cy = sum(p[1] for p in ring) / len(ring)
            x, y = frame.xy(cx, cy)
            if math.hypot(x, y) > radius:
                continue
            ground = tiles.ground(cx, cy)
            height = max((b.get("properties") or {}).get("height_m") or 8, modelled.get(b.get("id"), 0))
            if ground is None:
                continue
            out.append(([frame.xy(*p) for p in ring], ground + height, b.get("id")))
    return out


def inside(point, polygon):
    x, y = point
    hit = False
    for i in range(len(polygon)):
        (x1, y1), (x2, y2) = polygon[i], polygon[i - 1]
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / ((y2 - y1) or 1e-12) + x1:
            hit = not hit
    return hit


def greeting_table(config):
    opening = config.get("opening") or {}
    return {
        "title": opening.get("title") or config.get("title"),
        "language": opening.get("language"),
        "greetings": opening.get("greetings") or [],
        "absence_days": opening.get("absence_days", 14),
    }


FOV_DEG = 42  # the game camera's vertical field of view (game/src/main.js)
FRAME = (0.25, 0.45)  # the landmark with its own ground, as a share of the frame height
PULL_MAX_M = 2000  # a longer pull-out gets the shot's own home view next to the landmark
EYE_TURNS = (0, -35, 35, -70, 70)
EYE_ANGLES = (-4, 0, 5, 11)  # eye elevation over the landmark's top, degrees, as seen from the landmark


def sun_azimuth(when, lat, lon):
    """Solar azimuth in degrees clockwise from north (NOAA low-precision, as experience.sun_elevation)."""
    day = when.timetuple().tm_yday
    hour = when.hour + when.minute / 60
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
    angle = math.radians((hour * 60 + eot + 4 * lon) / 4 - 180)
    phi = math.radians(lat)
    zen = math.acos(
        max(-1, min(1, math.sin(phi) * math.sin(decl) + math.cos(phi) * math.cos(decl) * math.cos(angle)))
    )
    az = math.degrees(
        math.acos(
            max(
                -1,
                min(
                    1,
                    (math.sin(phi) * math.cos(zen) - math.sin(decl))
                    / (math.cos(phi) * math.sin(zen) or 1e-9),
                ),
            )
        )
    )
    return (az + 180) % 360 if angle > 0 else (540 - az) % 360


class BaseTerrain:
    """The base layer's 100 m terrain (decimetres over the datum), for the ground far behind a landmark."""

    def __init__(self, area, scene):
        base = (scene.get("base") or {}).get("file")
        self.data = load(Path(area) / base)["terrain"] if base and (Path(area) / base).exists() else None
        if self.data:
            rect = load(Path(area) / base)["rect"]
            self.x0, self.z0 = rect[0], rect[1]
        self.origin = Frame(*scene["origin"])

    def ground(self, lon, lat):
        if not self.data:
            return None
        x, y = self.origin.xy(lon, lat)
        c, r = round((x - self.x0) / self.data["step_m"]), round((-y - self.z0) / self.data["step_m"])
        if not (0 <= c < self.data["columns"] and 0 <= r < self.data["rows"]):
            return None
        return self.data["datum_m"] + self.data["heights"][r * self.data["columns"] + c] / 10


def score(tiles, landmark, spec, centre, home, prefer, lights_near, base=None, density=None, sun=None):
    """Scores of one landmark for every tried camera; the best camera is kept (rules in the module docstring)."""
    frame = Frame(landmark["lon"], landmark["lat"])
    ground = tiles.ground(*spec["origin"]) or 0
    height = max((part_top(p) for p in spec["parts"]), default=0)
    top = ground + height
    # The landmark with its own ground (a hill counts): from the lowest ground within 180 m to its top.
    low = min(
        [
            g
            for g in (
                tiles.ground(*frame.lonlat(math.cos(a) * r, math.sin(a) * r))
                for r in (90, 180)
                for a in [k * math.pi / 6 for k in range(12)]
            )
            if g is not None
        ]
        + [ground]
    )
    visible_h = top - low
    rank = prefer.index(landmark["id"]) if landmark["id"] in prefer else None
    preference = max(0.3, 1 - 0.15 * rank) if rank is not None else 0.3
    recognition = 0.6 * preference + 0.4 * min(1, height / 40)
    own = landmark.get("feature") or spec.get("target")
    near = footprints(tiles, landmark["lon"], landmark["lat"], 400, frame)
    # Tree crowns count as obstacles too (absolute top, crown radius), from the tiles' vegetation within 400 m.
    trees = {}
    for entry in tiles.near(landmark["lon"], landmark["lat"], 400):
        for f in tiles.data(entry).get("vegetation", []):
            c = (f.get("geometry") or {}).get("coordinates")
            props = f.get("properties") or {}
            if not c or not isinstance(c[0], (int, float)):
                continue
            x, y = frame.xy(c[0], c[1])
            if math.hypot(x, y) > 400:
                continue
            g = tiles.ground(c[0], c[1])
            if g is None:
                continue
            trees.setdefault((int(x // 10), int(y // 10)), []).append(
                (x, y, g + (props.get("height_m") or 10), (props.get("crown_diameter_m") or 6) / 2)
            )

    def tree_above(px, py, ph):
        for cell in ((int(px // 10) + i, int(py // 10) + j) for i in (-1, 0, 1) for j in (-1, 0, 1)):
            for x, y, top_t, r in trees.get(cell, ()):
                if top_t > ph and math.hypot(px - x, py - y) < r:
                    return True
        return False

    others = [
        t for poly, t, i in near if i != own and not inside((0, 0), poly) and math.hypot(*poly[0]) < 300
    ]
    margin = top - max(others, default=ground)
    stands_out = min(1, max(0, margin) / 20)
    # Distance for the middle of the frame range.
    distance = visible_h / (2 * math.tan(math.radians(FOV_DEG / 2)) * sum(FRAME) / 2)
    distance = min(1500, max(150, distance))
    cx, cy = frame.xy(*centre)
    away = math.atan2(-cy, -cx) if math.hypot(cx, cy) > 50 else math.radians(90)

    def ground_at(x, y):
        lon, lat = frame.lonlat(x, y)
        g = tiles.ground(lon, lat) if math.hypot(x, y) < 400 else None
        return g if g is not None else (base.ground(lon, lat) if base else None)

    best = None
    for turn in EYE_TURNS:
        angle = away + math.radians(turn)
        ux, uy = math.cos(angle), math.sin(angle)  # from the landmark towards the eye
        for elev in EYE_ANGLES:
            ex, ey = ux * distance, uy * distance
            eye_h = top + distance * math.tan(math.radians(elev))
            eg = ground_at(ex, ey)
            if eg is not None and eye_h < eg + 20:
                continue  # the eye would be in the ground
            aim_h = low + 0.7 * visible_h  # the landmark in the lower half, sky above it for the title
            share = visible_h / (2 * distance * math.tan(math.radians(FOV_DEG / 2)))
            in_frame = (
                1.0 if FRAME[0] <= share <= FRAME[1] else max(0, 1 - abs(share - sum(FRAME) / 2) / 0.25)
            )
            # Nothing in front: samples along the lines from the eye to the landmark's middle and top.
            blocked = 0
            for k in range(1, 25):
                u = k / 25
                px, py = ex * (1 - u), ey * (1 - u)
                for target in (aim_h, top - 0.15 * height):
                    ph = eye_h + (target - eye_h) * u
                    if math.hypot(px, py) > 30 and (
                        tree_above(px, py, ph)
                        or any(t > ph and inside((px, py), poly) for poly, t, i in near if i != own)
                    ):
                        blocked += 1
                        break
            clear = 1 - blocked / 24
            # Behind the silhouette: the ray from the eye over the landmark's top, continued 0.1-3 km beyond.
            slope = (top - eye_h) / distance
            behind, hits_ground, hits_building = 1.0, False, False
            for k in range(1, 30):
                r = 100 * k
                px, py = -ux * r, -uy * r
                h = top + slope * r
                g = ground_at(px, py)
                if g is not None and g + (25 if r > 400 else 0) > h:
                    hits_ground = True
                    break
                if r <= 400 and any(t > h and inside((px, py), poly) for poly, t, i in near if i != own):
                    hits_building = True
                    break
            behind = 0.0 if hits_building else 0.6 if hits_ground else 1.0
            # The city behind and below: massing objects in a 40 degree wedge 0.3-3 km beyond the landmark, seen
            # only when the eye looks down at the landmark's foot.
            city = 0.0
            if density and eye_h > low:
                n = 0
                for (dx, dy), count in density:
                    d = math.hypot(dx, dy)
                    if 300 <= d <= 3000 and (dx * -ux + dy * -uy) / d > math.cos(math.radians(20)):
                        n += count
                city = min(1, n / 6000)
            # Light on the side we see: the sun behind the camera by day (azimuth within 90 degrees of the view).
            view_bearing = (math.degrees(math.atan2(ux, uy))) % 360  # landmark -> eye, clockwise from north
            lit_day = 0.5
            if sun is not None:
                diff = abs((sun - view_bearing + 180) % 360 - 180)
                lit_day = 1.0 if diff < 70 else 0.6 if diff < 110 else 0.2
            lit_night = (
                1.0 if any(p.get("illumination") for p in spec["parts"]) else 0.6 if lights_near else 0.2
            )
            light = (lit_day + lit_night) / 2
            total = (
                0.2 * recognition + 0.2 * in_frame + 0.2 * behind + 0.15 * city + 0.15 * clear + 0.1 * light
            )
            cand = {
                "total": total,
                "turn": turn,
                "elev": elev,
                "eye": (ex, ey, eye_h),
                "aim": aim_h,
                "share": share,
                "in_frame": in_frame,
                "clear": clear,
                "behind": behind,
                "city": city,
                "lit_day": lit_day,
                "lit_night": lit_night,
            }
            if best is None or total > best["total"]:
                best = cand
    if best is None:
        return None
    ex, ey, eye_h = best["eye"]
    eye = frame.lonlat(ex, ey)
    hx, hy = frame.xy(home["lon"], home["lat"])
    pull_len = math.hypot(hx - ex, hy - ey)
    pull = {
        "bearing_deg": round(math.degrees(math.atan2(hx - ex, hy - ey)) % 360, 1),
        "length_m": round(pull_len),
        "to": "experience.home",
    }
    if pull_len > PULL_MAX_M:
        # Its own home view: the game's home framing (900 m, 55 degrees) on the landmark, from the shot's side.
        bearing = math.degrees(math.atan2(-ex, -ey)) % 360
        pull = {
            "bearing_deg": round(bearing, 1),
            "length_m": round(math.hypot(ex, ey)),
            "to": "own home",
            "home": {
                "lon": landmark["lon"],
                "lat": landmark["lat"],
                "distance_m": 900,
                "heading_deg": round(bearing, 1),
                "tilt_deg": 55,
            },
        }
    status, why = "proposed", None
    checks = [
        (
            best["in_frame"] >= 0.99,
            f"landmark {best['share']:.2f} of the frame, outside {FRAME[0]}-{FRAME[1]}",
        ),
        (best["clear"] >= 0.8, f"clear view {best['clear']:.2f} < 0.80"),
        (best["behind"] >= 0.6, "buildings behind its silhouette"),
        (best["total"] >= 0.62, f"total {best['total']:.2f} < 0.62"),
    ]
    for ok, reason in checks:
        if not ok:
            status, why = "rejected", reason
            break
    r3 = lambda v: round(v, 3)
    return {
        "id": landmark["id"],
        "name": landmark.get("name"),
        "landmark": {
            "lon": landmark["lon"],
            "lat": landmark["lat"],
            "ground_m": round(ground, 2),
            "height_m": round(height, 1),
            "visible_height_m": round(visible_h, 1),
            "target": spec.get("target"),
        },
        "camera": {
            "eye": [round(eye[0], 7), round(eye[1], 7)],
            "eye_m": round(eye_h, 1),
            "look_at": [landmark["lon"], landmark["lat"]],
            "look_at_m": round(best["aim"], 1),
            "distance_m": round(distance),
            "heading_turn_deg": best["turn"],
            "eye_angle_deg": best["elev"],
        },
        "pull_out": pull,
        "scores": {
            "recognition": r3(recognition),
            "frame_share": r3(best["share"]),
            "in_frame": r3(best["in_frame"]),
            "behind": r3(best["behind"]),
            "city_behind": r3(best["city"]),
            "clear_view": r3(best["clear"]),
            "sun_side": best["lit_day"],
            "night": best["lit_night"],
            "stands_out": r3(stands_out),
            "margin_m": round(margin, 1),
            "total": r3(best["total"]),
        },
        "status": status,
        **({"reason": why} if why else {}),
    }


def lights_near(tiles, landmark, metres=80):
    frame = Frame(landmark["lon"], landmark["lat"])
    for entry in tiles.near(landmark["lon"], landmark["lat"], metres):
        for f in tiles.data(entry).get("street_lighting", []):
            p = (f.get("geometry") or {}).get("coordinates")
            if p and math.hypot(*frame.xy(*p[:2])) <= metres:
                return True
    return False


def chunk_keys(massing_index, shot, frame_origin):
    """Massing chunks the shot sees: m1 within 2.5 km in front of the eye, m2 within 9 km (in front)."""
    if not massing_index:
        return {}
    index = load(massing_index)
    city = Frame(*frame_origin)
    ex, ey = city.xy(*shot["camera"]["eye"])
    lx, ly = city.xy(*shot["camera"]["look_at"])
    fx, fy = lx - ex, ly - ey
    norm = math.hypot(fx, fy) or 1
    fx, fy = fx / norm, fy / norm
    size = index.get("chunk_size_m", 2000)
    out = {"m1": [], "m2": []}
    for chunk in index["chunks"]:
        # bbox in city metres: x east, z south of the origin (docs/MUNICIPAL.md), so north is -z.
        x0, z0, x1, z1 = chunk["bbox"]
        cx, cy = (x0 + x1) / 2, -(z0 + z1) / 2
        dx, dy = cx - ex, cy - ey
        d = math.hypot(dx, dy)
        ahead = (dx * fx + dy * fy) > -size
        if d <= 2500 + size and ahead and chunk.get("m1"):
            out["m1"].append(chunk["key"])
        if d <= 9000 + size and ahead and chunk.get("m2"):
            out["m2"].append(chunk["key"])
    return out


def propose(area_dir, config, massing=None, count=5):
    tiles = Tiles(area_dir)
    scene = tiles.scene
    table = greeting_table(config)
    prefer = (config.get("opening") or {}).get("prefer", [])
    w, s, e, n = scene["bbox"]
    centre = (config.get("opening") or {}).get("city_centre") or [(w + e) / 2, (s + n) / 2]
    home = (scene.get("experience") or {}).get("home") or {"lon": centre[0], "lat": centre[1]}
    base = BaseTerrain(area_dir, scene)
    density = []
    if massing:
        index = load(massing)
        origin = Frame(*scene["origin"])
        for chunk in index["chunks"]:
            if chunk.get("m1"):
                x0, z0, x1, z1 = chunk["bbox"]
                density.append(((x0 + x1) / 2, -(z0 + z1) / 2, chunk["m1"].get("objects", 0)))
    sun = None
    clock = scene.get("clock") or {}
    hour = (scene.get("experience") or {}).get("default_hour")
    if clock.get("date") and hour and clock.get("timeZone"):
        from datetime import datetime, timezone
        from zoneinfo import ZoneInfo

        local = datetime.fromisoformat(f"{clock['date']}T{hour}").replace(tzinfo=ZoneInfo(clock["timeZone"]))
        sun = sun_azimuth(local.astimezone(timezone.utc), float(clock["latitude"]), float(clock["longitude"]))
    rows = []
    for landmark in scene.get("landmarks", []):
        spec = model_of(tiles, landmark)
        if not spec:
            continue
        Frame(landmark["lon"], landmark["lat"])
        origin_xy = Frame(*scene["origin"]).xy(landmark["lon"], landmark["lat"])
        local = [((x - origin_xy[0]), (y - origin_xy[1])) for x, y, _ in density]
        row = score(
            tiles,
            landmark,
            spec,
            centre,
            home,
            prefer,
            lights_near(tiles, landmark),
            base,
            [(xy, c) for xy, (_, _, c) in zip(local, density)],
            sun,
        )
        if row is None:
            continue
        row["_spec"] = spec
        rows.append(row)
    # One shot per model; the configuration's preferred landmarks first (in its order), then by total score.
    seen, unique = set(), []
    for row in sorted(
        rows,
        key=lambda r: (prefer.index(r["id"]) if r["id"] in prefer else len(prefer), -r["scores"]["total"]),
    ):
        if row["landmark"]["target"] in seen:
            continue
        seen.add(row["landmark"]["target"])
        unique.append(row)
    # Scoring version 3 (harness/opening_frame.py): compose each of the leading candidates for the ghost city, for
    # landscape and phone portrait separately; a shot is proposed only when both aspects pass.
    if massing and base.data:
        from .opening_frame import World

        world = World(load(Path(area_dir) / scene["base"]["file"]), load(massing), Path(massing).parent)
        composed = []
        for row in unique[: max(14, count + 6)]:
            compose_row(world, tiles, scene, row, home, sun)
            composed.append(row)
            tiles.cache.clear()
        unique = composed
    proposed = [
        r for r in unique if r["status"] == "proposed" or (r.get("ripple") or {}).get("status") == "proposed"
    ]
    chosen = proposed[:count] + [r for r in unique if r not in proposed][:6]
    origin = scene.get("origin")
    for shot in chosen:
        shot["massing_chunks"] = chunk_keys(massing, shot, origin) if massing and origin else {}
    return table, chosen, len(rows), tiles


def compose_row(world, tiles, scene, row, home, sun):
    """Replace a row's camera by the composed landscape and portrait cameras (opening_frame.compose)."""
    from .opening_frame import compose

    origin = Frame(*scene["origin"])
    spec = row["_spec"]
    lm_lon, lm_lat = row["landmark"]["lon"], row["landmark"]["lat"]
    world.patch(tiles, origin, lm_lon, lm_lat)
    x, y = origin.xy(lm_lon, lm_lat)
    ground = row["landmark"]["ground_m"]
    top = ground + row["landmark"]["height_m"]
    low = top - row["landmark"]["visible_height_m"]
    extent = 0
    for p in spec["parts"]:
        for v in p.get("vertices") or []:
            extent = max(extent, abs(v[0]), abs(v[2]))
        c = p.get("center") or p.get("start")
        if c:
            extent = max(extent, abs(c[0]), abs(c[2]))
    lm = {"x": x, "z": -y, "ground": ground, "top": top, "low": low, "r": min(45.0, max(6.0, extent))}
    # The main body for the close-up: horizontal points of the parts that reach 40 % of the height; its radius and
    # its long axis (compass bearing, from the points' principal direction in x east / z south).
    pts = []
    height = row["landmark"]["height_m"]
    for p in spec["parts"]:
        if part_top(p) < 0.4 * height:
            continue
        for v in p.get("vertices") or []:
            pts.append((v[0], v[2]))
        for key in ("center", "start", "end"):
            if p.get(key):
                c = p[key]
                half = p.get("size") or [0, 0, 0]
                pts += (
                    [(c[0] - half[0] / 2, c[2] - half[2] / 2), (c[0] + half[0] / 2, c[2] + half[2] / 2)]
                    if p.get("size")
                    else [(c[0], c[2])]
                )
    if len(pts) >= 3:
        a = np.array(pts, dtype=float)
        centre = a.mean(axis=0)
        cov = np.cov((a - centre).T)
        w_, v_ = np.linalg.eigh(cov)
        major = v_[:, int(np.argmax(w_))]
        lm["axis"] = math.atan2(major[0], -major[1])  # x east, z south -> bearing
        lm["body_r"] = float(min(60.0, max(4.0, np.max(np.hypot(a[:, 0] - centre[0], a[:, 1] - centre[1])))))
    cameras, evals, why = {}, {}, []
    for aspect in ("landscape", "portrait"):
        cam, e, reasons = compose(world, lm, aspect)
        if cam is None:
            why += [f"{aspect}: {r}" for r in reasons]
            continue
        f = (
            math.sin(cam["yaw"]) * math.cos(cam["pitch"]),
            math.sin(cam["pitch"]),
            -math.cos(cam["yaw"]) * math.cos(cam["pitch"]),
        )
        reach = math.hypot(lm["x"] - cam["eye_xz"][0], lm["z"] - cam["eye_xz"][1])
        look = (cam["eye_xz"][0] + f[0] * reach, cam["eye_y"] + f[1] * reach, cam["eye_xz"][1] + f[2] * reach)
        eye_ll = origin.lonlat(cam["eye_xz"][0], -cam["eye_xz"][1])
        look_ll = origin.lonlat(look[0], -look[2])
        cameras[aspect] = {
            "eye": [round(eye_ll[0], 7), round(eye_ll[1], 7)],
            "eye_m": round(cam["eye_y"], 1),
            "look_at": [round(look_ll[0], 7), round(look_ll[1], 7)],
            "look_at_m": round(look[1], 1),
            "distance_m": round(cam["distance"]),
            "bearing_deg": cam["bearing_deg"],
            "elevation_deg": cam["elevation_deg"],
            "place": cam["place"],
        }
        evals[aspect] = e
        why += [f"{aspect}: {r}" for r in reasons]
    row["composition"] = evals
    if "landscape" in cameras:
        row["camera"] = cameras["landscape"]
    if "portrait" in cameras:
        row["camera_portrait"] = cameras["portrait"]
    # Pull-out from the landscape eye.
    if "landscape" in cameras:
        ex, ey = Frame(lm_lon, lm_lat).xy(*cameras["landscape"]["eye"])
        hx, hy = Frame(lm_lon, lm_lat).xy(home["lon"], home["lat"])
        length = math.hypot(hx - ex, hy - ey)
        row["pull_out"] = {
            "bearing_deg": round(math.degrees(math.atan2(hx - ex, hy - ey)) % 360, 1),
            "length_m": round(length),
            "to": "experience.home",
        }
        if length > PULL_MAX_M:
            bearing = math.degrees(math.atan2(-ex, -ey)) % 360
            row["pull_out"] = {
                "bearing_deg": round(bearing, 1),
                "length_m": round(math.hypot(ex, ey)),
                "to": "own home",
                "home": {
                    "lon": lm_lon,
                    "lat": lm_lat,
                    "distance_m": 900,
                    "heading_deg": round(bearing, 1),
                    "tilt_deg": 55,
                },
            }
    # The ripple sequence (?intro=2): a close-up per aspect scored for the landmark, the end camera (the home view
    # the pull-back lands on) scored for the city.
    from .opening_frame import END_CITY_MIN, compose_closeup, evaluate_end

    home_pose = (row.get("pull_out") or {}).get("home") or {
        "lon": home["lon"],
        "lat": home["lat"],
        "distance_m": home.get("distance_m", 900),
        "heading_deg": home.get("heading_deg", 0),
        "tilt_deg": home.get("tilt_deg", 55),
    }
    hx, hy = origin.xy(home_pose["lon"], home_pose["lat"])
    hz = -hy
    hg = float(world.sample(np.array([hx]), np.array([hz]))[0][0])
    heading, tilt = math.radians(home_pose["heading_deg"]), math.radians(home_pose["tilt_deg"])
    horiz, vert = home_pose["distance_m"] * math.sin(tilt), home_pose["distance_m"] * math.cos(tilt)
    end_eye = np.array([hx - math.sin(heading) * horiz, hg + vert, hz + math.cos(heading) * horiz])
    ripple = {"closeup": {}, "closeup_eval": {}, "end_city": {}, "reasons": []}
    for aspect in ("landscape", "portrait"):
        cam, e, reasons = compose_closeup(world, lm, aspect, sun)
        ripple["reasons"] += [f"{aspect}: {r}" for r in reasons]
        if cam:
            f = (
                math.sin(cam["yaw"]) * math.cos(cam["pitch"]),
                math.sin(cam["pitch"]),
                -math.cos(cam["yaw"]) * math.cos(cam["pitch"]),
            )
            reach = cam["distance"]
            look = (
                cam["eye_xz"][0] + f[0] * reach,
                cam["eye_y"] + f[1] * reach,
                cam["eye_xz"][1] + f[2] * reach,
            )
            eye_ll = origin.lonlat(cam["eye_xz"][0], -cam["eye_xz"][1])
            look_ll = origin.lonlat(look[0], -look[2])
            ripple["closeup"][aspect] = {
                "eye": [round(eye_ll[0], 7), round(eye_ll[1], 7)],
                "eye_m": round(cam["eye_y"], 1),
                "look_at": [round(look_ll[0], 7), round(look_ll[1], 7)],
                "look_at_m": round(look[1], 1),
                "distance_m": round(cam["distance"]),
                "bearing_deg": cam["bearing_deg"],
            }
            ripple["closeup_eval"][aspect] = e
        city = evaluate_end(world, end_eye, heading, -(math.pi / 2 - tilt), aspect)
        ripple["end_city"][aspect] = city
        if city < END_CITY_MIN:
            ripple["reasons"].append(f"{aspect}: end camera: ghost city {city:.2f} < {END_CITY_MIN:.2f}")
    ripple["status"] = "proposed" if not ripple["reasons"] else "rejected"
    row["ripple"] = ripple
    if "landscape" in ripple["closeup"]:
        row["closeup"] = ripple["closeup"]["landscape"]
    if "portrait" in ripple["closeup"]:
        row["closeup_portrait"] = ripple["closeup"]["portrait"]
    sc = row["scores"]
    q = [
        0.35 * min(1, e["city_share"] / 0.5) + 0.25 * e["visible"] + 0.2 * (1 - e["behind_building"])
        for e in evals.values()
    ]
    sc.update(
        {
            "version": 3,
            "city_share_landscape": evals.get("landscape", {}).get("city_share"),
            "city_share_portrait": evals.get("portrait", {}).get("city_share"),
            "composition": round(sum(q) / max(1, len(q)) / 0.8, 3),
        }
    )
    sc["total"] = round(
        0.3 * sc["recognition"]
        + 0.5 * sc["composition"]
        + 0.2 * (sc.get("sun_side", 0.5) + sc.get("night", 0.2)) / 2,
        3,
    )
    if why:
        row["status"], row["reason"] = "rejected", "; ".join(why)
    else:
        row["status"] = "proposed"
        row.pop("reason", None)


def crop_lattice(terrain, box):
    """The terrain lattice cut to the lattice cells covering box [w, s, e, n] (row 0 is north)."""
    w, s, e, n = terrain["bbox"]
    columns, rows = terrain["columns"], terrain["rows"]
    dx, dy = (e - w) / (columns - 1), (n - s) / (rows - 1)
    c0 = max(0, math.floor((box[0] - w) / dx))
    c1 = min(columns - 1, math.ceil((box[2] - w) / dx))
    r0 = max(0, math.floor((n - box[3]) / dy))
    r1 = min(rows - 1, math.ceil((n - box[1]) / dy))
    elevations = [
        terrain["elevations"][r * columns + c] for r in range(r0, r1 + 1) for c in range(c0, c1 + 1)
    ]
    out = {
        **terrain,
        "bbox": [w + c0 * dx, n - r1 * dy, w + c1 * dx, n - r0 * dy],
        "columns": c1 - c0 + 1,
        "rows": r1 - r0 + 1,
        "elevations": elevations,
    }
    if isinstance(terrain.get("lattice"), dict):
        out["lattice"] = {
            **terrain["lattice"],
            "column": terrain["lattice"].get("column", 0) + c0,
            "row": terrain["lattice"].get("row", 0) + r0,
        }
    return out


def touches(geometry, box):
    """Any coordinate of a GeoJSON geometry inside box."""

    def walk(c):
        if isinstance(c[0], (int, float)):
            return box[0] <= c[0] <= box[2] and box[1] <= c[1] <= box[3]
        return any(walk(x) for x in c)

    coordinates = (geometry or {}).get("coordinates")
    return bool(coordinates) and walk(coordinates)


def mini_tile(tiles, shot, spec, radius=170):
    """The landmark as the game draws it, with its ground: a cut of its leaf tile (version 3 tile format) holding the
    terrain lattice and lidar detail around it, its architecture and target buildings, and the ground cover, paths,
    trees and street lights within `radius` metres. The game builds it with the tile builder (tile worker), so the
    landmark, the hill, its slopes and trees look as they do in play."""
    lon, lat = spec["origin"]
    entry = tiles.at(lon, lat)
    tile = tiles.data(entry)
    dlat, dlon = radius / METRES_PER_DEGREE_LAT, radius / metres_per_degree_lon(lat)
    box = [lon - dlon, lat - dlat, lon + dlon, lat + dlat]
    terrain = crop_lattice(tile["terrain"], box) if tile.get("terrain") else None
    tbox = terrain["bbox"] if terrain else box
    frame = Frame(lon, lat)
    specs = [a for a in tile.get("architecture", []) if math.hypot(*frame.xy(*a["origin"])) <= 90]
    targets = {a["target"] for a in specs}
    out = {
        "version": tile.get("version", 3),
        "column": tile.get("column"),
        "row": tile.get("row"),
        "bbox": tbox,
        "content_bounds": tbox,
        "architecture": specs,
        "buildings": [b for b in tile.get("buildings", []) if b.get("id") in targets],
        "geography": [
            f for f in tile.get("geography", []) if f.get("id") in targets or touches(f.get("geometry"), tbox)
        ],
        "land_cover": [f for f in tile.get("land_cover", []) if touches(f.get("geometry"), tbox)],
        "vegetation": [f for f in tile.get("vegetation", []) if touches(f.get("geometry"), tbox)],
        "street_lighting": [f for f in tile.get("street_lighting", []) if touches(f.get("geometry"), tbox)],
        "context": [],
        "shorelines": [],
        "outdoor_advertising": [],
        "street_lighting_context": [],
    }
    if terrain:
        out["terrain"] = terrain
    for key in ("terrain_detail_height", "terrain_detail_normal"):
        detail = tile.get(key)
        if detail and not (
            detail["bbox"][2] < tbox[0]
            or detail["bbox"][0] > tbox[2]
            or detail["bbox"][3] < tbox[1]
            or detail["bbox"][1] > tbox[3]
        ):
            out[key] = detail
    return out


def package(shot, tiles=None):
    body = {
        "kind": "opening-package",
        "version": 2,
        "shot": shot["id"],
        "landmark": {**shot["landmark"], "name": shot["name"]},
        "massing": shot.get("massing_chunks", {}),
    }
    if tiles is not None:
        body["tile"] = mini_tile(tiles, shot, shot["_spec"])
    text = json.dumps(body, separators=(",", ":"), sort_keys=True)
    return body, hashlib.sha256(text.encode()).hexdigest()[:16], len(text.encode())


def command(args):
    area_dir = Path(args.area)
    config_path = Path(args.config) if args.config else ROOT / "configs" / ((defaults.CITY or "city") + ".json")
    config = load(config_path)
    if defaults.CITY and not config.get("opening") and config_path.stem != defaults.CITY:
        config = {**config, "opening": load(ROOT / "configs" / (defaults.CITY + ".json")).get("opening")}
    table, shots, considered, tiles = propose(area_dir, config, args.massing, args.count)
    files = []
    block = {
        "version": VERSION,
        **{k: v for k, v in table.items() if v is not None},
        "shots": [],
        "source": f"derived: harness/opening.py over {considered} modelled landmarks; status is a proposal for review",
    }
    for shot in shots:
        body, sha, size = package(shot, tiles)
        name = f"opening-{shot['id']}-{sha}.json"
        files.append((name, body, size))
        entry = {k: v for k, v in shot.items() if not k.startswith("_") and k != "massing_chunks"}
        entry["package"] = {
            "file": name,
            "bytes": size,
            "sha256_16": sha,
            "massing": {k: len(v) for k, v in shot.get("massing_chunks", {}).items()},
        }
        block["shots"].append(entry)
    report = {"area": str(area_dir), "config": str(config_path), "considered": considered, "opening": block}
    if args.report:
        write_json(Path(args.report), report)
    for shot in block["shots"]:
        s = shot["scores"]
        print(
            f"{shot['status']:9s} {shot['id']:24s} total {s['total']:.2f} recog {s['recognition']:.2f} frame {s['frame_share']:.2f} "
            f"behind {s['behind']:.1f} city {s['city_behind']:.2f} clear {s['clear_view']:.2f} sun {s['sun_side']} night {s['night']} "
            f"city L/P {s.get('city_share_landscape')}/{s.get('city_share_portrait')} "
            f"| ripple {shot.get('ripple', {}).get('status')} end city {shot.get('ripple', {}).get('end_city')} "
            f"close {[(k, v.get('frame_share'), v.get('sky_behind')) for k, v in shot.get('ripple', {}).get('closeup_eval', {}).items()]} "
            f"{'; '.join(shot.get('ripple', {}).get('reasons', []))} "
            f"pull {shot['pull_out']['length_m']} m {shot['pull_out']['to']} {shot.get('reason', '')}  package {shot['package']['bytes']} B",
            flush=True,
        )
    if args.write:
        scene_path = area_dir / "scene.json"
        scene = load(scene_path)
        scene.setdefault("experience", {})["opening"] = block
        for name, body, _ in files:
            write_json(area_dir / name, body)
        write_json(scene_path, scene)
        print(f"wrote experience.opening and {len(files)} packages to {area_dir}", flush=True)
