# SPDX-License-Identifier: GPL-3.0-or-later
"""`./city municipal heritage-gaps`: notable buildings that a built district still draws as generic fabric.

A building is notable when the city facts give it a Wikidata item, a heritage register code (KPD), an architect or an
architectural style. It is a gap when its owning detailed scene has neither an architecture model for it nor a roof
plan. Separately, the check lists synthetic (footprint-rule) heights on notable buildings, large civic and office types
and large buildings in an office quarter: a 77 m municipal tower once stood at 12.8 m that way. Run it after every district pass (docs/MUNICIPAL.md, "Notable buildings"): model each gap, give it a roof
plan, or record why it stays generic in the reviewed file. A significant district ships with no unexplained gap.

Inputs are files the pipeline already writes: a street atlas (scene.json with `details`) and the facts bundle of the same
city (facts-*.json with `things`). Nothing is fetched.
"""

import json
import math
from pathlib import Path

from .atlas_io import read_detail

NOTABLE_KEYS = ("wikidata", "kpd_ref", "architect", "style")
# A synthetic (footprint-rule) height on these is a likely error: towers and civic slabs drawn as 12.8 m boxes.
CIVIC_TYPES = {"office", "commercial", "hotel", "government", "civic", "public"}
CIVIC_AREA_M2 = 1500
OFFICE_QUARTER_AREA_M2 = 1000


def _value(thing, key):
    return (thing.get(key) or {}).get("value")


def is_notable(thing):
    """The notable-building predicate: a fact record with a Wikidata item, a heritage register code, an architect or a style."""
    return any(key in thing for key in NOTABLE_KEYS)


def notable_ids(facts_dir):
    """The ids of the notable buildings in a facts bundle directory."""
    return set(_building_facts(facts_dir)[1])


def _building_facts(facts_dir):
    """Read the scoped check's building inventory and its notable records from the facts tiles."""
    paths = sorted(Path(facts_dir).glob("facts-*.json"))
    if not paths:
        raise ValueError(f"No facts tiles in {facts_dir}")
    building_ids, notable = set(), {}
    for path in paths:
        for ident, thing in json.loads(path.read_text(encoding="utf-8"))["things"].items():
            if ident.startswith("building-"):
                building_ids.add(ident)
                if is_notable(thing):
                    notable[ident] = thing
    return building_ids, notable


def _centroid(geometry):
    rings = (
        geometry["coordinates"] if geometry["type"] == "Polygon" else max(geometry["coordinates"], key=len)
    )
    ring = rings[0]
    return sum(x for x, _ in ring) / len(ring), sum(y for _, y in ring) / len(ring)


def _distance_km(a, b):
    return math.hypot((a[0] - b[0]) * 111.32 * math.cos(math.radians(b[1])), (a[1] - b[1]) * 111.132)


def find_gaps(
    atlas_dir, facts_dir, areas=None, around=None, radius_km=None, reviewed=None, height_reviews=None
):
    """Return a report dict: notable buildings per owning window, the gaps among them and the reviewed exceptions."""
    atlas_dir = Path(atlas_dir)
    manifest = json.loads((atlas_dir / "scene.json").read_text(encoding="utf-8"))
    if not manifest["details"]:
        raise ValueError("The atlas has no detailed windows")
    if areas and (missing_areas := set(areas) - {detail["id"] for detail in manifest["details"]}):
        raise ValueError(f"Unknown detailed windows: {', '.join(sorted(missing_areas))}")
    facts_ids, notable = _building_facts(facts_dir)
    missing_facts = set()
    reviewed = reviewed or {}
    height_reviews = height_reviews or {}
    rows, seen, modelled, planned = [], set(), 0, 0
    heights, height_seen = [], set()
    for detail in manifest["details"]:
        if areas and detail["id"] not in areas:
            continue
        scene = read_detail(atlas_dir, detail)
        models = {entry["target"] for entry in scene.get("architecture") or []}
        for feature in scene["buildings"]["features"]:
            ident = feature["id"]
            props = feature["properties"]
            centre = _centroid(feature["geometry"])
            if around and radius_km and _distance_km(centre, around) > radius_km:
                continue
            if ident not in facts_ids:
                missing_facts.add(ident)
            if props.get("height_status") == "Synthetic" and ident not in height_seen:
                area = props.get("footprint_area_m2") or 0
                context = (props.get("fabric") or {}).get("context")
                reason = (
                    "notable"
                    if ident in notable
                    else "civic or office type"
                    if props.get("building_type") in CIVIC_TYPES and area >= CIVIC_AREA_M2
                    else "office quarter"
                    if context == "office" and area >= OFFICE_QUARTER_AREA_M2
                    else None
                )
                if reason:
                    height_seen.add(ident)
                    heights.append(
                        dict(
                            id=ident,
                            window=detail["id"],
                            name=props.get("name") or _value(notable.get(ident, {}), "name"),
                            type=props.get("building_type"),
                            footprint_m2=area,
                            height_m=props.get("height_m"),
                            why=reason,
                            lon=round(centre[0], 6),
                            lat=round(centre[1], 6),
                            reviewed=height_reviews.get(ident),
                        )
                    )
            if ident not in notable or ident in seen:
                continue
            seen.add(ident)
            props, thing = feature["properties"], notable[ident]
            status = "model" if ident in models else "roof plan" if props.get("roof_plan") else "generic"
            modelled += status == "model"
            planned += status == "roof plan"
            if status != "generic":
                continue
            rows.append(
                dict(
                    id=ident,
                    window=detail["id"],
                    name=_value(thing, "name") or props.get("name"),
                    lon=round(centre[0], 6),
                    lat=round(centre[1], 6),
                    footprint_m2=props.get("footprint_area_m2"),
                    height_m=props.get("height_m"),
                    wikidata=_value(thing, "wikidata"),
                    kpd=bool(thing.get("kpd_ref")),
                    style=[s.get("label") for s in (_value(thing, "style") or []) if isinstance(s, dict)],
                    architect=_value(thing, "architect"),
                    reviewed=reviewed.get(ident),
                )
            )
    rows.sort(key=lambda r: (r["reviewed"] is not None, -(r["footprint_m2"] or 0)))
    open_gaps = [r for r in rows if r["reviewed"] is None]
    heights.sort(key=lambda r: (r["reviewed"] is not None, -(r["footprint_m2"] or 0)))
    open_heights = [r for r in heights if r["reviewed"] is None]
    return dict(
        notable=len(seen),
        modelled=modelled,
        roof_plans=planned,
        generic=len(rows),
        reviewed_generic=len(rows) - len(open_gaps),
        open=len(open_gaps),
        gaps=rows,
        synthetic_heights=len(heights),
        open_heights=len(open_heights),
        heights=heights,
        buildings_missing_facts=sorted(missing_facts),
        around=list(around) if around else None,
        radius_km=radius_km,
        areas=sorted(areas) if areas else None,
    )


def markdown(report):
    lines = [
        "# Notable buildings drawn as generic fabric",
        "",
        f"{report['notable']} notable buildings (Wikidata, KPD code, architect or style in the city facts): "
        f"{report['modelled']} modelled, {report['roof_plans']} with a roof plan, {report['generic']} generic, "
        f"of which {report['reviewed_generic']} are reviewed and {report['open']} open.",
        "",
        "| Window | Name | Wikidata | KPD | Style | Footprint m² | Id | Reviewed |",
        "| --- | --- | --- | --- | --- | ---: | --- | --- |",
    ]
    if missing := report["buildings_missing_facts"]:
        lines[2:2] = [
            f"Facts are missing for {len(missing)} in-scope building IDs. "
            "The notable-building count may be incomplete.",
            "",
        ]
    for r in report["gaps"]:
        lines.append(
            f"| {r['window']} | {r['name'] or '—'} | {r['wikidata'] or ''} | {'yes' if r['kpd'] else ''} | "
            f"{', '.join(r['style'])} | {r['footprint_m2'] or ''} | `{r['id']}` | {r['reviewed'] or ''} |"
        )
    lines += [
        "",
        "## Synthetic heights to source",
        "",
        f"{report['synthetic_heights']} buildings keep a footprint-rule height although they are notable, a large civic or office "
        f"type, or large in an office quarter; {report['open_heights']} open. Give each a published or registry height "
        "(a building override or a landmark entry) or record why the rule height stands.",
        "",
        "| Window | Name | Type | Why | Footprint m² | Height m | Id | Reviewed |",
        "| --- | --- | --- | --- | ---: | ---: | --- | --- |",
    ]
    for r in report["heights"]:
        lines.append(
            f"| {r['window']} | {r['name'] or '—'} | {r['type'] or ''} | {r['why']} | {r['footprint_m2']} | {r['height_m']} | "
            f"`{r['id']}` | {r['reviewed'] or ''} |"
        )
    return "\n".join(lines) + "\n"


def command(args):
    if (args.around is None) != (args.radius_km is None) or (
        args.radius_km is not None and (not math.isfinite(args.radius_km) or args.radius_km <= 0)
    ):
        raise SystemExit("--around and a positive --radius-km must be supplied together")
    reviews = {}
    if args.reviewed:
        reviews = json.loads(Path(args.reviewed).read_text(encoding="utf-8"))["buildings"]
    architecture_reviews = {
        k: reason
        for k, v in reviews.items()
        if (reason := v.get("architecture_reason", v.get("reason", "")).strip())
    }
    height_reviews = {k: reason for k, v in reviews.items() if (reason := v.get("height_reason", "").strip())}
    facts = args.facts or Path(str(Path(args.atlas)).rstrip("/") + "-facts")
    try:
        report = find_gaps(
            args.atlas,
            facts,
            set(args.areas) if args.areas else None,
            tuple(args.around) if args.around else None,
            args.radius_km,
            architecture_reviews,
            height_reviews,
        )
    except ValueError as exc:
        raise SystemExit(str(exc)) from exc
    if args.output:
        Path(args.output).write_text(
            json.dumps(report, indent=1, ensure_ascii=False) + "\n", encoding="utf-8"
        )
    if args.markdown:
        Path(args.markdown).write_text(markdown(report), encoding="utf-8")
    print(
        f"heritage gaps: {report['notable']} notable, {report['modelled']} modelled, {report['roof_plans']} roof plans, "
        f"{report['generic']} generic ({report['reviewed_generic']} reviewed, {report['open']} open)"
    )
    for r in [r for r in report["gaps"] if r["reviewed"] is None][:12]:
        print(f"  {r['window']}: {r['name'] or r['id']} ({r['footprint_m2']} m²)")
    print(f"synthetic heights: {report['synthetic_heights']} to source ({report['open_heights']} open)")
    for r in [r for r in report["heights"] if r["reviewed"] is None][:8]:
        print(
            f"  {r['window']}: {r['name'] or r['id']} ({r['type']}, {r['footprint_m2']} m², {r['height_m']} m, {r['why']})"
        )
    missing_facts_count = len(report["buildings_missing_facts"])
    if missing_facts_count:
        print(
            f"facts coverage: {missing_facts_count} in-scope building IDs are missing from the facts bundle"
        )
    if args.strict and (report["open"] or report["open_heights"] or missing_facts_count):
        raise SystemExit(
            f"{report['open']} notable buildings without a model, roof plan or review; "
            f"{report['open_heights']} synthetic heights without a source or review; "
            f"{missing_facts_count} buildings without facts"
        )


def add_command(commands):
    gaps = commands.add_parser(
        "heritage-gaps",
        help="List notable buildings (Wikidata, KPD, architect, style) that a "
        "built district still draws as generic fabric (docs/MUNICIPAL.md).",
    )
    gaps.add_argument("atlas", type=Path, help="Street atlas directory with scene.json and detail scenes.")
    gaps.add_argument("--facts", type=Path, help="Facts bundle directory (default: <atlas>-facts).")
    gaps.add_argument(
        "--areas", nargs="+", help="Only these detailed windows (the windows of a district pass)."
    )
    gaps.add_argument(
        "--around", nargs=2, type=float, metavar=("LON", "LAT"), help="Centre of a radius filter."
    )
    gaps.add_argument("--radius-km", type=float, help="Radius around --around.")
    gaps.add_argument(
        "--reviewed",
        type=Path,
        help="JSON {buildings: {id: {architecture_reason, height_reason}}} for reviewed exceptions.",
    )
    gaps.add_argument("--output", type=Path, help="Write the full report as JSON.")
    gaps.add_argument("--markdown", type=Path, help="Write a readable table.")
    gaps.add_argument(
        "--strict",
        action="store_true",
        help="Fail on open architecture or height gaps, or missing building facts.",
    )
