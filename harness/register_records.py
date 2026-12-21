# SPDX-License-Identifier: GPL-3.0-or-later
"""Build facts from normalised building register tables.

The host adapter provides stable building keys, coordinates in longitude and latitude,
local code maps, renovation thresholds and provenance. The optional second table may
lack stable keys. Match it only on a fingerprint unique in both tables. Use integer
hundredths of a square metre for gross and living areas in that fingerprint.
"""

import json
import math
from collections import Counter, defaultdict
from pathlib import Path

FACT_FIELDS = {"year_built", "wall", "finish", "renovated", "renovated_year", "floors"}  # what the rules read


def number(value):
    """A float, or None for a missing or unreadable value."""
    try:
        result = float(value)
    except (TypeError, ValueError):
        return None
    return result if math.isfinite(result) else None


def whole(value):
    result = number(value)
    return None if result is None or result != int(result) else int(result)


def valid_year(config, value):
    year = whole(value)
    return year if year is not None and config["year"]["min"] <= year <= config["year"]["max"] else None


def cents(value):
    result = number(value)
    return None if result is None else round(result * 100)


def code_map(groups):
    return {code: name for name, codes in groups.items() if isinstance(codes, list) for code in codes}


def area_m2(value):
    """Square metres from a register area, or None when it is missing or outside the engine's range of 1 to 1,000,000."""
    result = number(value)
    return round(result, 2) if result is not None and 1 <= result <= 1_000_000 else None


def fingerprint(item, with_living=True):
    if item["floors"] is None or item["year"] is None or item["gross"] is None:
        return None
    return (
        (item["floors"], item["year"], item["gross"], item["living"])
        if with_living
        else (item["floors"], item["year"], item["gross"])
    )


def fingerprint_join(buildings, registered):
    """Match rows when the same floors, year, gross and living areas occur once on each side.

    Return the second table's rows by building key and diagnostics by building group.
    """
    secondary = defaultdict(list)
    coarse = set()
    for item in registered:
        if (full := fingerprint(item)) is not None:
            secondary[full].append(item)
            coarse.add(fingerprint(item, False))
    mine = Counter(full for item in buildings if (full := fingerprint(item)) is not None)
    matched, counts = {}, Counter()
    for item in buildings:
        full = fingerprint(item)
        if full is None:
            counts[item["group"] + ": no floors, year or gross area"] += 1
            continue
        counts[item["group"] + ": eligible"] += 1
        candidates = secondary.get(full, [])
        if len(candidates) == 1 and mine[full] == 1:
            matched[item["key"]] = candidates[0]
            counts[item["group"] + ": unique"] += 1
        elif candidates:
            counts[item["group"] + ": ambiguous"] += 1
            if len({candidate["wall"] for candidate in candidates}) == 1:
                counts[item["group"] + ": ambiguous with one wall code"] += 1
        elif fingerprint(item, False) in coarse:
            counts[item["group"] + ": living area differs"] += 1
        else:
            counts[item["group"] + ": unmatched"] += 1
    return matched, counts


# --- the renovated estimate ------------------------------------------------------------------------------------


def renovation(config, item, joined):
    """(set of fired criteria, renovated year) of one building. The criteria are evidence of a renovation of a building
    finished before the cutoff year; a building with no signal stays unknown (never false)."""
    rules = config["renovated"]
    if item["year"] is None or item["year"] >= rules["pre_cutoff_year"]:
        return set(), None
    cutoff = rules["pre_cutoff_year"]
    fired = set()
    energy = item["energy"]
    if energy is None and joined and joined["energy"] is not None:
        energy = config["energy_class_codes"].get(str(joined["energy"]))
    if energy in rules["energy_classes"]:
        fired.add("energy_class")
    ends = [y for y in (item["recon_end"], joined and joined["recon_end"]) if y]
    if any(y >= cutoff for y in ends):
        fired.add("reconstruction")
    heat = item["heat"]
    if (
        heat is not None
        and 0 < heat < rules["heat_use_kwh_m2_below"]
        and (item["floors"] or 0) >= rules["heat_use_min_floors"]
        and item["group"] in rules["heat_use_groups"]
    ):
        fired.add("heat_use")
    if joined and joined["finish"] in rules["external_finish_codes"]:
        fired.add("finish")
    fired &= set(rules["criteria_need_pre_cutoff"])
    starts = [y for y in (item["recon_start"], joined and joined["recon_start"]) if y]
    years = [y for y in ends if y >= cutoff] or [y for y in starts if y >= cutoff]
    return fired, (max(years) if fired and years else None)


# --- the facts file --------------------------------------------------------------------------------------------


def facts_records(config, buildings, points, joined, *, source_id, block_min_floors):
    """(records, stats). One record per building that has a register point and at least one fact."""
    wall_of, finish_of = code_map(config["wall_codes"]), code_map(config["finish_codes"])
    records, stats = [], Counter()
    combos, block_combos = Counter(), Counter()
    seen = set()
    for item in sorted(buildings, key=lambda i: (i["group"] != "residential", i["key"])):
        if item["key"] in seen:
            stats["duplicate keys skipped"] += 1
            continue
        seen.add(item["key"])
        point = points.get(item["key"])
        if point is None:
            stats[item["group"] + ": no register point"] += 1
            continue
        stats[item["group"] + ": with register point"] += 1
        secondary = joined.get(item["key"])
        record = dict(lon=round(point[0], 7), lat=round(point[1], 7))
        status = {}
        if item["year"]:
            record["year_built"] = item["year"]
        if item["floors"]:
            record["floors"] = item["floors"]
        # The size the register gives the building. The engine compares it with the footprint it matches and rejects a
        # record that describes a yard building, a section or a different building (smaller-part, larger).
        if item["floor_area"]:
            record["floor_area_m2"] = item["floor_area"]
        if secondary and secondary["footprint"]:
            record["footprint_m2"] = secondary["footprint"]
        if secondary:
            stats["wall code present"] += secondary["wall"] is not None
            wall = wall_of.get(secondary["wall"])
            if wall:
                record["wall"] = wall
                status["wall"] = "Observed"
            elif secondary["wall"] is not None:
                stats["wall code omitted: %s" % secondary["wall"]] += 1
            finish = finish_of.get(secondary["finish"])
            if finish and finish != wall:
                record["finish"] = finish
                status["finish"] = "Observed"
        fired, year = renovation(config, item, secondary)
        if (
            item["group"] == "residential"
            and (item["floors"] or 0) >= block_min_floors
            and (item["year"] or 9999) < config["renovated"]["pre_cutoff_year"]
        ):
            stats["blocks"] += 1
            stats["blocks flagged"] += bool(fired)
            for name in fired:
                stats["blocks by " + name] += 1
            block_combos["+".join(sorted(fired)) or "none"] += 1
        if fired:
            record["renovated"] = True
            status["renovated"] = "Estimated"
            if year:
                record["renovated_year"] = year
            for name in fired:
                stats["renovated by " + name] += 1
            combos["+".join(sorted(fired))] += 1
            stats["renovated"] += 1
        if not FACT_FIELDS & set(record):
            stats["no facts"] += 1
            continue
        if status:
            record["status"] = status
        record["source"] = source_id
        record["reference"] = item["key"]
        records.append(record)
        for field in (
            "year_built",
            "floors",
            "wall",
            "finish",
            "renovated",
            "renovated_year",
            "floor_area_m2",
            "footprint_m2",
        ):
            stats["records with " + field] += field in record
        stats["records with a size"] += "floor_area_m2" in record or "footprint_m2" in record
    stats["renovated combinations"] = dict(sorted(combos.items()))
    stats["block combinations"] = dict(sorted(block_combos.items()))
    return records, stats


def scene_coverage(records, scene_path):
    """Count footprints with uniquely contained points by field, before the engine checks building size."""
    from shapely import STRtree
    from shapely.geometry import Point, shape

    scene = json.loads(Path(scene_path).read_text())
    features = scene["buildings"]["features"]
    shapes = [shape(f["geometry"]) for f in features]
    if not shapes:
        return {"footprints": 0}
    tree = STRtree(shapes)
    west, south, east, north = scene.get("bbox") or shapes_bounds(shapes)
    found = defaultdict(list)
    counts = Counter(footprints=len(features))
    for record in records:
        if not (west <= record["lon"] <= east and south <= record["lat"] <= north):
            continue
        hits = tree.query(Point(record["lon"], record["lat"]), predicate="covered_by")
        if len(hits) == 1:
            found[int(hits[0])].append(record)
        elif hits.size:
            counts["points on several footprints"] += 1
        else:
            counts["points on no footprint"] += 1
    for hit in found.values():
        counts["footprints with a fact"] += 1
        for field in ("year_built", "wall", "finish", "renovated", "floors"):
            counts["footprints with " + field] += any(field in r for r in hit)
    return dict(counts)


def shapes_bounds(shapes):
    xs = [s.bounds for s in shapes]
    return (min(b[0] for b in xs), min(b[1] for b in xs), max(b[2] for b in xs), max(b[3] for b in xs))
