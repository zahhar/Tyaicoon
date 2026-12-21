# SPDX-License-Identifier: GPL-3.0-or-later
"""`./city fabric-review SCENE.json`: which fabric rule decided each ordinary building, and what still needs a look."""

import json
from collections import Counter
from pathlib import Path

from . import fabric_reference
from .atlas_io import read_detail
from .building_fabric import use_of
from .building_facts import FIELDS
from .building_facts import metrics as facts_metrics
from .scene_tiles import resolve_scene


def _scenes(path, kind=None):
    """The district scenes behind a path, one at a time: the scene itself, or each detailed district of an atlas.
    `kind`, a list, receives "scene" or "atlas" before the first district."""
    scene = json.loads(path.read_text())
    if kind is not None:
        kind.append("scene" if scene.get("version") == 1 and "buildings" in scene else "atlas")
    if scene.get("version") == 1 and "buildings" in scene:
        yield scene
    elif scene.get("details"):
        for entry in scene["details"]:
            yield read_detail(path.parent, entry)
    else:
        raise ValueError("Expected a version 1 district scene or an atlas with detailed districts")


def scene_features(path):
    """The buildings of a district scene, or of every detailed district of an atlas next to its scene.json."""
    return [f for scene in _scenes(path) for f in scene["buildings"]["features"]]


def scene_fact_records(path):
    """The match counts of the building facts file that the build stored (summed over an atlas's districts), or None
    when the scene was built without one."""
    try:
        return scan(path)["fact_records"]
    except ValueError:
        return None


def scene_reviewed_skips(path):
    """The decisions the profile's reviewed contexts refused each rule (`metrics.buildings.fabric_reviewed_skipped`),
    summed over an atlas's districts, or {} when the scene has none."""
    try:
        return scan(path)["skips"]
    except ValueError:
        return {}


def _slim(feature):
    """What the review reads of a building, without its geometry."""
    props = feature["properties"]
    kept = {k: props[k] for k in ("building_type", "height_m", "footprint_area_m2", "use", "use_hint", "fabric") if k in props}
    if activity := props.get("activity"):
        kept["activity"] = {k: activity[k] for k in ("use",) if k in activity}
        kept["activity"]["addresses"] = [a for a in activity.get("addresses", []) if isinstance(a, dict)][:1]
    if props.get("roof_plan"):
        kept["roof_plan"] = True
    return dict(id=feature["id"], properties=kept)


def scan(path):
    """One pass over a scene or an atlas: the buildings (slimmed, no geometry), the ids with an own model, the match
    counts of the facts file and the refused decisions of reviewed contexts, and whether the path was a single
    district scene (`partial`). Each district is read once and dropped, so the memory the review needs does not grow
    with the geometry of the city."""
    features, models, found, skips, kind = [], set(), [], Counter(), []
    for scene in _scenes(path, kind):
        features.extend(_slim(f) for f in scene["buildings"]["features"])
        models.update(model["target"] for model in scene.get("architecture", []))
        stats = scene.get("metrics", {}).get("buildings", {})
        if stats.get("fabric_fact_records"):
            found.append(stats["fabric_fact_records"])
        skips.update(stats.get("fabric_reviewed_skipped", {}))
    records = _sum_records(found) if found else None
    return dict(
        features=features,
        models=models,
        fact_records=records,
        skips=dict(sorted(skips.items())),
        partial=kind == ["scene"],
    )


def _sum_records(found):
    """The match counts of the districts added up: numbers add, the counts by reason add by reason, and the lists of
    rejected records join (in the order of their buildings)."""
    total = {}
    for record in found:
        for key, value in record.items():
            if isinstance(value, dict):
                part = total.setdefault(key, Counter())
                part.update(value)
            elif isinstance(value, list):
                total.setdefault(key, []).extend(value)
            else:
                total[key] = total.get(key, 0) + value
    for key, value in total.items():
        if isinstance(value, Counter):
            total[key] = dict(value)
        elif isinstance(value, list):
            value.sort(key=lambda row: (row["id"], row["record"], row["reason"]))
    return total


def reference_file(args):
    """The reference file of the command: `--reference`, or the `fabric_reference_file` of the area configuration
    named by `--area`; None when neither is given."""
    named, area = getattr(args, "reference", None), getattr(args, "area", None)
    if named and area:
        raise ValueError("Give --reference or --area, not both")
    if area:
        from .context import area as load_area

        config = load_area(area)
        if not config.get("fabric_reference_file"):
            raise ValueError(f"The configuration {area} names no fabric_reference_file")
        return Path(config["_directory"]) / config["fabric_reference_file"]
    return Path(named) if named else None


def check_reference(features, path, facts=None, strict=False, models=(), partial=False):
    """Compare the buildings of a scene with a reference file: (text, failed). `models` are the ids with an own
    architecture model, which the street check does not count. `partial` says the buildings are one district of a
    city the file lists: `min` and the entries that match nothing are then not checked (see fabric_reference)."""
    reference = fabric_reference.load_file(path)
    streets = fabric_reference.bundle_streets(facts, fabric_reference.street_names(reference)) if facts else {}
    check = fabric_reference.Check(reference, streets, partial)
    for feature in features:
        check.see(feature["id"], feature["properties"], feature["id"] in models)
    mismatches, unmatched = check.result()
    text = fabric_reference.render(
        mismatches, unmatched, strict, check.not_rule_decided(), check.min_not_checked(), partial
    )
    return text, fabric_reference.failed(mismatches, unmatched, strict)


def report(features, fact_records=None):
    fabrics = [(f, f["properties"].get("fabric")) for f in features]
    decided = [(f, fabric) for f, fabric in fabrics if fabric]
    review = []
    for feature, fabric in decided:
        if fabric.get("review"):
            props = feature["properties"]
            review.append(
                dict(
                    id=feature["id"],
                    kind=props.get("building_type"),
                    use=use_of(props),
                    height_m=props.get("height_m"),
                    area_m2=props.get("footprint_area_m2"),
                    context=fabric.get("context"),
                    form=fabric.get("form"),
                    rule=fabric.get("rule"),
                )
            )
    review.sort(key=lambda row: row["id"])
    conflicts = sorted(
        (
            dict(id=f["id"], recorded=entry["value"], **entry["conflict"], rule=fabric.get("rule"))
            for f, fabric in decided
            if (entry := (fabric.get("facts") or {}).get("floors")) and entry.get("conflict")
        ),
        key=lambda row: row["id"],
    )

    def count(key):
        return dict(sorted(Counter(fabric.get(key) for _, fabric in decided if fabric.get(key)).items()))

    return dict(
        buildings=len(features),
        with_fabric=len(decided),
        without_fabric=len(features) - len(decided),
        without_rule=sum(1 for _, fabric in decided if not fabric.get("rule")),
        rules=count("rule"),
        evidence=count("evidence"),
        families=count("family"),
        contexts=count("context"),
        forms=count("form"),
        facts=facts_metrics(features),
        fact_records=fact_records,
        conflicts=conflicts,
        unread_finish=dict(
            sorted(
                Counter(
                    fabric["facts"]["finish"]["value"]
                    for _, fabric in decided
                    if (fabric.get("facts") or {}).get("finish", {}).get("unread")
                ).items()
            )
        ),
        review=review,
    )


def render(result, limit=50):
    lines = [
        f"{result['buildings']} buildings: {result['with_fabric']} with an ordinary fabric, "
        f"{result['without_fabric']} without (own architecture or none), {len(result['review'])} to review"
    ]
    if result["without_rule"]:
        lines.append(
            f"{result['without_rule']} fabric records carry no rule (built before rules were recorded)"
        )
    for title, key in (
        ("Rules", "rules"),
        ("Evidence", "evidence"),
        ("Families", "families"),
        ("Contexts", "contexts"),
        ("Forms", "forms"),
    ):
        if result[key]:
            lines.append(f"{title}: " + ", ".join(f"{name} {n}" for name, n in result[key].items()))
    if result["facts"]:
        lines.append(
            "Supplied facts (buildings per status): "
            + "; ".join(
                f"{field} " + ", ".join(f"{status} {n}" for status, n in result["facts"][field].items())
                for field in FIELDS
                if field in result["facts"]
            )
        )
    if records := result["fact_records"]:
        lines.append(
            f"Fact records: {records['records']} in the file, {records['matched']} matched, "
            f"{records['unmatched']} unmatched, {records['ambiguous']} ambiguous, "
            f"{records['outside']} outside the area, {records.get('own_architecture', 0)} on buildings with their own model"
        )
    if records and records.get("rejected"):
        by = ", ".join(f"{reason} {n}" for reason, n in records.get("rejected_by", {}).items())
        if records.get("rejected_by_basis"):
            by += "; by basis " + ", ".join(f"{basis} {n}" for basis, n in records["rejected_by_basis"].items())
        parts = f", {records['parts']} of them parts of a building another record described" if records.get("parts") else ""
        lines.append(f"Fact records rejected ({records['rejected']}: {by}{parts}): building, record, reference, reason, basis, record value, scene value")
        listed = records.get("rejected_records", [])
        for row in listed[:limit] if limit else listed:
            lines.append(
                f"  {row['id']}, {row['record']}, {row.get('reference') or '-'}, {row['reason']}, {row.get('basis') or '-'}, "
                f"{row['recorded']} {row['unit']}, {row['scene']} {row['unit']}"
            )
        if limit and len(listed) > limit:
            lines.append(f"  ... and {records['rejected'] - limit} more (--limit 0 lists all)")
    if unread := result.get("unread_finish"):
        lines.append(
            "Finish words no rule takes (buildings): " + ", ".join(f"{word} {n}" for word, n in unread.items())
        )
    if conflicts := result.get("conflicts"):
        lines.append(f"Storeys conflicts ({len(conflicts)}): building, recorded storeys, scene storeys, basis, rule")
        for row in conflicts[:limit] if limit else conflicts:
            lines.append(f"  {row['id']}, {row['recorded']}, {row['scene']}, {row['basis']}, {row['rule'] or '-'}")
        if limit and len(conflicts) > limit:
            lines.append(f"  ... and {len(conflicts) - limit} more (--limit 0 lists all)")
    if skipped := result.get("reviewed_skipped"):
        lines.append(
            "Reviewed contexts refused (decisions skipped per rule): "
            + ", ".join(f"{rule} {n}" for rule, n in skipped.items())
        )
    review = result["review"]
    if review:
        lines.append("Review (id, kind, use, height m, area m2, context, form):")
        for row in review[:limit] if limit else review:
            lines.append(
                "  "
                + ", ".join(
                    "-" if row[k] is None else str(row[k])
                    for k in ("id", "kind", "use", "height_m", "area_m2", "context", "form")
                )
            )
        if limit and len(review) > limit:
            lines.append(f"  ... and {len(review) - limit} more (--limit 0 lists all)")
    return "\n".join(lines)


def add_command(commands):
    sub = commands.add_parser(
        "fabric-review",
        help="Count the fabric rules behind a built scene and list the buildings that need review.",
    )
    sub.add_argument(
        "scene", help="Built area name, folder or scene.json path (a district scene or an atlas)."
    )
    sub.add_argument(
        "--strict",
        action="store_true",
        help="Exit 1 while any building still needs review (expected until the city has written rules for its patterns).",
    )
    sub.add_argument("--limit", type=int, default=50, help="Rows of the review list to print (0 lists all).")
    sub.add_argument(
        "--reference",
        metavar="FILE",
        help="Also compare the scene with a reference file of reviewed buildings and streets and their expected "
        "families. A mismatch exits with 1.",
    )
    sub.add_argument(
        "--area",
        metavar="CONFIG",
        help="Take the reference file from the fabric_reference_file of this area configuration.",
    )
    sub.add_argument(
        "--facts",
        metavar="DIR",
        help="A city facts bundle (facts-*.json): its street facts name the street of each building for the reference check.",
    )
    sub.add_argument(
        "--whole",
        action="store_true",
        help="Treat a single district scene as the whole city for the reference check: enforce min and warn about "
        "entries that match no building. An atlas is always checked whole.",
    )
    sub.add_argument(
        "--strict-reference",
        action="store_true",
        help="Exit 1 as well when a reference entry matches no building (a warning otherwise).",
    )


def command(args):
    path = resolve_scene(args.scene)
    reference = reference_file(args)
    scanned = scan(path)
    features = scanned["features"]
    result = report(features, scanned["fact_records"])
    if scanned["skips"]:
        result["reviewed_skipped"] = scanned["skips"]
    print(render(result, args.limit))
    failed = False
    if reference:
        text, failed = check_reference(
            features,
            reference,
            getattr(args, "facts", None),
            getattr(args, "strict_reference", False),
            scanned["models"],
            scanned["partial"] and not getattr(args, "whole", False),
        )
        print(text)
    return 1 if failed or (args.strict and result["review"]) else 0
