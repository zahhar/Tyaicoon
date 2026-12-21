# SPDX-License-Identifier: GPL-3.0-or-later
"""Author an opening and a credit reel from a district. Only approved fields reach the game."""

import json
import math
import re
from pathlib import Path
from urllib.parse import urlsplit

from shapely.geometry import shape

from . import opening_board, scene_tiles
from .opening import part_top

CAMERA = dict(bearing=164, distance=3.7, eye=0.36, aim=0.46, title_y=0.35, greeting_y=0.73, offset=0)
REPO = "https://github.com/shalenchanka/Tyaicoon"


def register(commands):
    intro = commands.add_parser("intro", help="Choose a building and create an opening camera and greetings.")
    intro.add_argument("scene", help="Built district ID or version 1 scene path.")
    intro.add_argument("--list", action="store_true", help="List opening candidates without writing files.")
    intro.add_argument("--target", help="Building ID. Defaults to the first ranked candidate.")
    intro.add_argument("--title", help="Short title to display in the sky.")
    intro.add_argument(
        "--greeting", action="append", metavar="HH:MM=TEXT", help="Local start time. Repeat for other times."
    )
    intro.add_argument("--bearing", type=float, default=CAMERA["bearing"])
    intro.add_argument("--out", type=Path)
    credits = commands.add_parser(
        "credits", help="Create the people and roles shown beside the source register."
    )
    credits.add_argument("scene", help="Built district ID or scene path.")
    credits.add_argument("--author", required=True, help="Public display name, with permission.")
    credits.add_argument("--role", default="City creator")
    credits.add_argument("--author-url")
    credits.add_argument("--city-repository", help="Public HTTPS link to the city project")
    credits.add_argument("--card", action="append", metavar="ROLE=NAME", help="Repeat to add credit cards.")
    credits.add_argument("--out", required=True, type=Path)


def text(value, field, limit=80):
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > limit:
        raise ValueError(f"{field} needs 1 to {limit} characters")
    return value.strip()


def link(value):
    value = text(value, "Link", 2048)
    url = urlsplit(value)
    if (
        url.scheme != "https"
        or not url.hostname
        or url.username is not None
        or url.password is not None
        or "\\" in value
        or any(c.isspace() for c in value)
    ):
        raise ValueError("Provide a public HTTPS link without credentials")
    return value


def candidates(scene):
    if scene.get("version") != 1:
        raise ValueError("Use the original district scene before tiling")
    models = {item["target"]: item for item in scene.get("architecture", [])}
    rows = []
    for f in scene["buildings"]["features"]:
        props, key = f["properties"], f["id"]
        model = models.get(key)
        height = max((part_top(p) for p in model["parts"]), default=0) if model else props.get("height_m")
        if not height or not math.isfinite(height) or height <= 0:
            continue
        lon, lat = model["origin"] if model else shape(f["geometry"]).representative_point().coords[0]
        west, south, east, north = scene["bbox"]
        if west <= lon <= east and south <= lat <= north:
            rows.append(
                dict(
                    target=key,
                    name=(model or {}).get("name") or props.get("name") or key,
                    modeled=bool(model),
                    height_m=height,
                    lon=lon,
                    lat=lat,
                )
            )
    return sorted(rows, key=lambda row: (not row["modeled"], -row["height_m"], row["target"]))


def intro_board(scene, config):
    if not scene.get("clock", {}).get("timeZone"):
        raise ValueError("An intro needs a scene clock with a date and timeZone")
    if not isinstance(config, dict) or config.get("version") != 1:
        raise ValueError("Expected a version 1 intro profile")
    name = text(config["title"], "Title", 48)
    days = config.get("absence_days", 14)
    if type(days) is not int or days < 0:
        raise ValueError("absence_days must be a nonnegative integer")
    greetings = config.get("greetings")
    if not isinstance(greetings, dict) or not greetings:
        raise ValueError("Provide local greetings keyed by HH:MM")
    copy = []
    for start, phrase in sorted(greetings.items()):
        if not re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", start):
            raise ValueError(f"Invalid greeting time {start}. Use HH:MM")
        copy.append({"from": start, "text": text(phrase, "Greeting", 48)})
    shots = config.get("shots")
    if not isinstance(shots, list) or not 1 <= len(shots) <= 8:
        raise ValueError("Provide one to eight opening shots")
    buildings = {item["target"]: item for item in candidates(scene)}
    subjects, studies = [], []
    for i, shot in enumerate(shots):
        if not isinstance(shot, dict) or set(shot) - {"target", *CAMERA}:
            raise ValueError("Unknown camera field or invalid shot")
        subject = buildings.get(shot.get("target"))
        if not subject:
            raise ValueError(f"Opening target is not a building in this area: {shot.get('target')}")
        key = f"view-{i + 1}"
        lon, lat, height = (subject[k] for k in ("lon", "lat", "height_m"))
        ground = scene_tiles.elevation(scene["terrain"], 0, lon, lat)
        landmark = dict(
            target=subject["target"],
            lon=lon,
            lat=lat,
            height_m=height,
            visible_height_m=height,
            ground_m=ground,
        )
        subjects.append(dict(id=key, assessment="proposed", landmark=landmark))
        camera = {k: shot.get(k, v) for k, v in CAMERA.items()}
        studies.append(dict(shot=key, style="postcard", **camera))
    opening_board.validate(studies, {row["id"]: {"status": "proposed"} for row in subjects})
    opening = dict(version=1, title=name, absence_days=days, greetings=copy, shots=subjects)
    return dict(version=1, opening=opening, studies=studies)


def credit_reel(scene, config):
    if not isinstance(config, dict) or config.get("version") != 1:
        raise ValueError("Expected a version 1 credits profile")
    cards = config.get("cards")
    if not isinstance(cards, list) or not cards:
        raise ValueError("Provide at least one credit card")
    pages = []
    for row in cards:
        if not isinstance(row, list) or len(row) not in (2, 3):
            raise ValueError("Each credit needs a role, display names and an optional profile URL")
        page = [text(row[0], "Role"), text(row[1], "Display names", 150)]
        if len(row) == 3:
            page.append(link(row[2]))
        pages.append(page)
    reel = dict(
        city=scene["title"],
        author=text(config["author"], "Author"),
        role=text(config["role"], "Role"),
        harness="Tyaicoon",
        repository=REPO,
        cards=pages,
    )
    if config.get("authorUrl"):
        reel["authorUrl"] = link(config["authorUrl"])
    if "cityRepository" in config:
        reel["cityRepository"] = link(config["cityRepository"])
    if "year" in config:
        if type(config["year"]) is not int or not 1000 <= config["year"] <= 9999:
            raise ValueError("Use a four-digit year")
        reel["year"] = config["year"]
    if "cityLicense" in config or "cityLicenseUrl" in config:
        reel.update(
            cityLicense=text(config.get("cityLicense"), "City artwork terms"),
            cityLicenseUrl=link(config.get("cityLicenseUrl")),
        )
    if "adaptation" in config:
        reel["adaptation"] = text(config["adaptation"], "Adaptation", 700)
    return reel


def compile_presentation(context, scene):
    presentation = {}
    for kind, compile_profile in (("intro", intro_board), ("credits", credit_reel)):
        if filename := context.config.get(kind + "_file"):
            profile = json.loads(context.reference(filename).read_text(encoding="utf-8"))
            presentation[kind] = compile_profile(scene, profile)
    return presentation


def pair(value):
    key, sep, body = value.partition("=")
    if not sep or not key.strip() or not body.strip():
        raise ValueError("Use HH:MM=TEXT for a greeting or ROLE=NAME for a credit")
    return [key.strip(), body.strip()]


def create(args):
    scene = json.loads(scene_tiles.resolve_scene(args.scene).read_text(encoding="utf-8"))
    if args.command == "intro":
        rows = candidates(scene)
        if not rows:
            raise ValueError("The opening needs at least one building with height evidence")
        if args.list:
            for row in rows:
                kind = "model" if row["modeled"] else "footprint"
                print(f"{row['target']}\t{row['height_m']:.1f} m\t{kind}\t{row['name']}")
            return
        if not args.out:
            raise ValueError("Use --list or provide --out intro.json")
        greetings = [pair(v) for v in (args.greeting or ["00:00=Welcome"])]
        if len(dict(greetings)) != len(greetings):
            raise ValueError("Give each greeting a distinct start time")
        draft = dict(
            version=1,
            title=args.title or scene["title"],
            absence_days=14,
            greetings=dict(greetings),
            shots=[dict(CAMERA, target=args.target or rows[0]["target"], bearing=args.bearing)],
        )
        intro_board(scene, draft)
        print(f"Proposed opening on {draft['shots'][0]['target']}. Check framing with ?intro=3.")
    else:
        draft = dict(
            version=1,
            author=args.author,
            role=args.role,
            cards=[pair(v) for v in args.card or []] + [["City construction & game engine", "Tyaicoon"]],
        )
        if args.author_url:
            draft["authorUrl"] = args.author_url
        if args.city_repository:
            draft["cityRepository"] = args.city_repository
        credit_reel(scene, draft)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("x", encoding="utf-8") as file:
        json.dump(draft, file, ensure_ascii=False, indent=2, allow_nan=False)
        file.write("\n")
    print(f"Set {args.command}_file in the area profile to the path of {args.out}, then rebuild.")
