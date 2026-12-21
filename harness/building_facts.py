# SPDX-License-Identifier: GPL-3.0-or-later
"""Building facts a city supplies from outside the map (the optional `building_facts_file`).

A register, a field survey or classified street imagery can say what a mapped footprint does not: the year a building
was built, its wall material, whether it was renovated. The file holds one record per observation, each located by a
feature id or by a point inside the footprint, with a status per fact. This module reads and checks the file, matches
the records to footprints and merges them. The fabric rules (building_fabric.py) read the result as rule facts, and the
scene keeps what was used in `properties.fabric.facts`.

A record may also carry the size the source gives the building (`footprint_m2`, `floor_area_m2`). Before a matched
record is applied it is compared with the footprint and the building's own storeys (see `Facts.check`): a record that
describes a much smaller or larger thing, or a different number of storeys, is rejected and counted, and the building
is decided as if it did not exist.
"""

import json
import math
from collections import Counter

from shapely import STRtree
from shapely.geometry import Point, shape

from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon

EVIDENCE = ("Observed", "Derived", "Estimated", "Synthetic")
# The facts a record can carry, in the order a scene lists them.
FIELDS = ("year_built", "wall", "finish", "renovated", "renovated_year", "floors")
# The size a source gives the building. They are not facts the rules read: they only tell whether a record fits.
SIZE_FIELDS = ("footprint_m2", "floor_area_m2")
RECORD_KEYS = {"id", "lon", "lat", "status", "source", "reference", "note", *FIELDS, *SIZE_FIELDS}
SOURCE_KEYS = {"name", "url", "license", "licence", "retrieved", "note", "check"}
DOCUMENT_KEYS = {"version", "sources", "records", "note", "checks"}
CHECK_KEYS = {
    "enabled",
    "area_ratio",
    "proxy_area_ratio",
    "storeys_diff",
    "storeys_ratio",
    "storey_height_m",
    "conflict_diff",
    "listed_rejections",
}
# How far a record may differ from the building before it is rejected (see Facts.check). `area_ratio` bounds the
# footprint divided by the record's footprint, and `proxy_area_ratio` does the same when the record's footprint is only
# a proxy (the floor area over the storeys, which attics, basements and outbuildings spoil). Storeys are rejected when
# they differ by more than `storeys_diff` and by more than the factor `storeys_ratio`; a height gives storeys at
# `storey_height_m` (the engine's own 3.2 m per mapped storey); storeys that differ by `conflict_diff` or more are a
# conflict (see Facts.match). At most `listed_rejections` rejected records are listed per scene; the counts are
# always complete.
CHECK_DEFAULTS = dict(
    enabled=True,
    area_ratio=(0.5, 2.0),
    proxy_area_ratio=(0.33, 3.0),
    storeys_diff=2,
    storeys_ratio=2.0,
    storey_height_m=3.2,
    conflict_diff=2,
    listed_rejections=1000,
)
REASONS = ("smaller-part", "larger", "storeys")
BASES = ("footprint", "proxy", "storeys")
# A spelling of a wall or finish that the file may use for the value the engine already reads from mapped walls.
ALIASES = {"timber": "wood", "render": "plaster"}
# Walls the mapped tags give are Observed. Every other supplied fact stands alone.
MAPPED_STATUS = "Observed"
# The rule fact each supplied fact feeds. A rule that reads a rule fact has used the supplied fact behind it.
RULE_FACT = dict(
    year_built="year", wall="wall", finish="finish", renovated="renovated", floors="floors"
)
USED_BY = {
    "year": ("year_built",),
    "era": ("year_built",),
    **{v: (k,) for k, v in RULE_FACT.items()},
    # Two derived rule facts: whether a supplied finish names another exterior than the wall, and whether the
    # supplied storeys disagree with the scene's.
    "finish_differs": ("finish",),
    "floors_conflict": ("floors",),
}
YEARS = (1000, 2100)


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _integer(value, where, key, low, high):
    if not isinstance(value, int) or isinstance(value, bool) or not low <= value <= high:
        raise ValueError(f"{where}: {key} must be a whole number from {low} to {high}")
    return value


def _text(value, where, key):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{where}: {key} must be text")
    return value.strip()


def _size(value, where, key):
    if not _number(value) or not 1 <= value <= 1_000_000:
        raise ValueError(f"{where}: {key} must be a number of square metres from 1 to 1000000")
    return value


def weakest(*statuses):
    """The weakest of the given evidence statuses (Observed is the strongest, Synthetic the weakest)."""
    return max(statuses, key=EVIDENCE.index)


def _record(index, record, sources, source):
    where = f"{source} records[{index}]"
    if not isinstance(record, dict):
        raise ValueError(f"{where}: expected an object")
    if bad := set(record) - RECORD_KEYS:
        raise ValueError(f"{where}: unknown key {sorted(bad)[0]!r}")
    identifier = record.get("id")
    has_point = "lon" in record or "lat" in record
    if identifier is None and not has_point:
        raise ValueError(f"{where}: give an id or a lon and lat inside the footprint")
    if identifier is not None:
        _text(identifier, where, "id")
    if has_point:
        for key, bound in (("lon", 180), ("lat", 90)):
            if not _number(record.get(key)) or abs(record[key]) > bound:
                raise ValueError(f"{where}: {key} must be a number within {bound} degrees")
    facts = {}
    if "year_built" in record:
        facts["year_built"] = _integer(record["year_built"], where, "year_built", *YEARS)
    for key in ("wall", "finish"):
        if key in record:
            value = _text(record[key], where, key).lower()
            facts[key] = ALIASES.get(value, value)
    if "renovated" in record:
        if not isinstance(record["renovated"], bool):
            raise ValueError(f"{where}: renovated must be true or false")
        facts["renovated"] = record["renovated"]
    if "renovated_year" in record:
        facts["renovated_year"] = _integer(record["renovated_year"], where, "renovated_year", *YEARS)
        if facts.get("renovated") is False:
            raise ValueError(f"{where}: renovated_year contradicts renovated false")
        facts.setdefault("renovated", True)
    if "floors" in record:
        facts["floors"] = _integer(record["floors"], where, "floors", 1, 200)
    sizes = {key: _size(record[key], where, key) for key in SIZE_FIELDS if key in record}
    if not facts:
        raise ValueError(f"{where}: no fact. Give at least one of {', '.join(FIELDS)}")
    named = record.get("status", {})
    if not isinstance(named, dict) or (bad := set(named) - {*FIELDS, *SIZE_FIELDS}):
        raise ValueError(
            f"{where}: status must be an object keyed by fact names ({', '.join(FIELDS)}) or size names ({', '.join(SIZE_FIELDS)})"
        )
    if bad := next((v for v in named.values() if v not in EVIDENCE), None):
        raise ValueError(f"{where}: unknown status {bad!r}. Known: {', '.join(EVIDENCE)}")
    origin = record.get("source")
    if origin is not None and origin not in sources:
        raise ValueError(f"{where}: source {origin!r} is not listed under sources")
    if "reference" in record:
        _text(record["reference"], where, "reference")
    statuses = {field: named.get(field, "Observed") for field in facts}
    if "renovated_year" in facts and "renovated_year" not in named:
        statuses["renovated_year"] = named.get("renovated", "Observed")
    if "renovated" in facts and "renovated" not in named and "renovated_year" in named:
        statuses["renovated"] = named["renovated_year"]
    sizes = {key: dict(value=value, status=named.get(key, "Observed")) for key, value in sizes.items()}
    for field in facts:
        facts[field] = dict(value=facts[field], status=statuses[field], **({"source": origin} if origin else {}))
    point = (record["lon"], record["lat"]) if has_point else None
    return dict(
        id=identifier,
        point=point,
        facts=facts,
        sizes=sizes,
        source=origin,
        reference=record.get("reference"),
        # The statuses all facts and sizes carry, for a source that opts out of the check (see Facts.check).
        strongest=all(entry["status"] == EVIDENCE[0] for entry in (*facts.values(), *sizes.values())),
    )


def _checks(block, source):
    """The tolerances of the plausibility check: the defaults, then the file's `checks` block over them."""
    if block is None:
        return dict(CHECK_DEFAULTS)
    where = f"{source} checks"
    if not isinstance(block, dict) or set(block) - CHECK_KEYS:
        raise ValueError(f"{where}: expected an object with {', '.join(sorted(CHECK_KEYS))}")
    checks = dict(CHECK_DEFAULTS, **block)
    if not isinstance(checks["enabled"], bool):
        raise ValueError(f"{where}: enabled must be true or false")
    for key in ("area_ratio", "proxy_area_ratio"):
        ratio = checks[key]
        if (
            not isinstance(ratio, (list, tuple))
            or len(ratio) != 2
            or not all(_number(v) for v in ratio)
            or not 0 < ratio[0] <= 1 <= ratio[1]
        ):
            raise ValueError(f"{where}: {key} must be [low, high] with 0 < low <= 1 <= high")
        checks[key] = tuple(ratio)
    for key, low in (("storeys_diff", 0), ("conflict_diff", 1), ("listed_rejections", 0)):
        if not isinstance(checks[key], int) or isinstance(checks[key], bool) or checks[key] < low:
            raise ValueError(f"{where}: {key} must be a whole number of at least {low}")
    for key, low, high in (("storeys_ratio", 1, 100), ("storey_height_m", 1.5, 10)):
        if not _number(checks[key]) or not low <= checks[key] <= high:
            raise ValueError(f"{where}: {key} must be a number from {low} to {high}")
    return checks


def footprint_area(feature):
    """The footprint area of a feature in square metres: the scene's `footprint_area_m2`, else measured from the
    outline (degrees scaled at the latitude of its middle)."""
    value = feature["properties"].get("footprint_area_m2")
    if _number(value) and value > 0:
        return value
    outline = shape(feature["geometry"])
    return outline.area * METRES_PER_DEGREE_LAT * metres_per_degree_lon(outline.centroid.y)


def scene_storeys(props, status, storey_height_m=CHECK_DEFAULTS["storey_height_m"]):
    """(storeys, basis) the scene itself gives a building, or None. A mapped storey count always counts. A height
    counts as storeys (`storey_height_m` each, at least one) unless it is a pure guess: an `Observed`, `Derived` or
    `Estimated` height (a measurement, a lidar surface, a mapped height tag) is evidence, a `Synthetic` one (the massing
    rule for a footprint nobody measured) only counts against a record of `status` Synthetic as well."""
    floors = props.get("floors")
    if isinstance(floors, int) and not isinstance(floors, bool) and floors > 0:
        return floors, "floors"
    height = props.get("height_m")
    rank = EVIDENCE.index(props["height_status"]) if props.get("height_status") in EVIDENCE else None
    if _number(height) and height > 0 and rank is not None and (rank < EVIDENCE.index("Synthetic") or status == "Synthetic"):
        return max(1, round(height / storey_height_m)), "height"
    return None


class Supplied(dict):
    """The supplied facts of one building ({fact: entry}), with whether the facts file uses the checked form (so the
    fabric record says what an exterior fact stood on, see Profile.decide)."""

    traced = False


class Facts:
    """A checked facts file: its sources and records, ready to match against footprints."""

    def __init__(self, document, source="building facts"):
        if not isinstance(document, dict) or document.get("version") != 1:
            raise ValueError(f"{source}: expected an object with version 1")
        if bad := set(document) - DOCUMENT_KEYS:
            raise ValueError(f"{source}: unknown key {sorted(bad)[0]!r}")
        sources = document.get("sources", {})
        if not isinstance(sources, dict):
            raise ValueError(f"{source}: sources must be an object")
        for key, entry in sources.items():
            if not isinstance(entry, dict) or set(entry) - SOURCE_KEYS:
                raise ValueError(
                    f"{source} source {key!r}: expected an object with {', '.join(sorted(SOURCE_KEYS))}"
                )
            _text(entry.get("name"), f"{source} source {key!r}", "name")
            if "check" in entry and not isinstance(entry["check"], bool):
                raise ValueError(f"{source} source {key!r}: check must be true or false")
        records = document.get("records")
        if not isinstance(records, list):
            raise ValueError(f"{source}: records must be a list")
        self.source = source
        self.sources = sources
        self.checks = _checks(document.get("checks"), source)
        self.records = [_record(i, record, sources, source) for i, record in enumerate(records)]
        # A file that uses a finish, a size or a `checks` block is the checked form. Older files keep their scenes
        # byte for byte, so they get no `basis` in the fabric record.
        self.traced = "checks" in document or any(
            record["sizes"] or "finish" in record["facts"] for record in self.records
        )

    def check(self, feature, record, by_id=False):
        """Whether `record` plausibly describes `feature`: None when it does, else the reason it does not, as
        {reason, record, building, unit}. The checks run in this order.

        - `smaller-part`: the footprint is more than `area_ratio[1]` times the record's `footprint_m2`. When the
          record has only a floor area, its footprint is a proxy (`floor_area_m2` over `floors`; with no `floors`, the
          footprint may not exceed the whole floor area) and `proxy_area_ratio` is the band. The record describes a part of the building, a yard building inside a block, say.
        - `larger`: the footprint is less than the low end of the band times the record's footprint.
        - `storeys`: the record's `floors` differ from the scene's storeys (see scene_storeys) by more than
          `storeys_diff` and by more than the factor `storeys_ratio`.

        A record without size fields or floors always fits. `check: false` on a source exempts a record that names its
        building by `id` and whose every fact and size is `Observed`; a record found by its point is always checked."""
        checks = self.checks
        if not checks["enabled"] or (by_id and record["strongest"] and self.sources.get(record["source"], {}).get("check") is False):
            return None
        props = feature["properties"]
        sizes = {key: entry["value"] for key, entry in record["sizes"].items()}
        floors = record["facts"].get("floors")
        floors = floors["value"] if floors else None
        expected = sizes.get("footprint_m2") or (
            sizes["floor_area_m2"] / floors if floors and "floor_area_m2" in sizes else None
        )
        area = footprint_area(feature) if expected or sizes else None
        # The footprint itself is firm; a footprint derived from the floor area is a proxy and gets the wider band.
        proxy = "footprint_m2" not in sizes
        low, high = checks["proxy_area_ratio" if proxy else "area_ratio"]
        basis = "proxy" if proxy else "footprint"
        if expected:
            ratio = area / expected
            if ratio > high or ratio < low:
                return dict(
                    reason="smaller-part" if ratio > high else "larger",
                    recorded=round(expected, 1),
                    scene=round(area, 1),
                    unit="m2",
                    basis=basis,
                )
        elif "floor_area_m2" in sizes and area / sizes["floor_area_m2"] > high:
            return dict(
                reason="smaller-part",
                recorded=round(sizes["floor_area_m2"], 1),
                scene=round(area, 1),
                unit="m2",
                basis=basis,
            )
        if floors:
            found = scene_storeys(props, record["facts"]["floors"]["status"], checks["storey_height_m"])
            if found and self._storeys_differ(floors, found[0], reject=True):
                return dict(reason="storeys", recorded=floors, scene=found[0], unit="storeys", basis="storeys")
        return None

    def _storeys_differ(self, recorded, scene, reject=False):
        """Whether two storey counts differ enough to be rejected (`reject`) or else to be a conflict."""
        gap = abs(recorded - scene)
        if not reject:
            return gap >= self.checks["conflict_diff"]
        return gap > self.checks["storeys_diff"] and max(recorded, scene) > self.checks["storeys_ratio"] * min(recorded, scene)

    def _conflict(self, feature, entry):
        """The supplied storeys with the scene's own storeys noted as `conflict` when they disagree, else the entry."""
        if not self.checks["enabled"]:
            return entry
        found = scene_storeys(feature["properties"], entry["status"], self.checks["storey_height_m"])
        if found and self._storeys_differ(entry["value"], found[0]):
            return dict(entry, conflict=dict(scene=found[0], basis=found[1]))
        return entry

    def match(self, features, bbox=None):
        """Merge the records onto the footprints: ({feature id: {fact: entry}}, report).

        A record with an `id` goes to that feature. Otherwise (or when the id names no footprint) its point must lie
        inside exactly one footprint. A record that matches none, or several, is counted and not applied. A point
        outside `bbox` belongs to another area and is counted as `outside`, not as unmatched. A record that reached a
        footprint is then checked against it (see `check`): a record that does not fit is `rejected` (the building is
        decided as if it did not exist), counted by reason, and listed in `rejected_records`. When several records
        reach one building, the ones that fit decide: for each fact the better status wins, then the later record. A
        `smaller-part` record beside one that fit is counted under `parts` as well: it describes a part of the
        building and does not override it. The keys of the rejections are in the report only when a record was
        rejected. The `floors` of a record that is applied but differs from the scene's storeys carry a `conflict`
        (the scene's `scene` value and its `basis`, `floors` or `height`)."""
        shapes = [shape(f["geometry"]) for f in features]
        tree = STRtree(shapes)
        by_id = {f["id"]: i for i, f in enumerate(features)}
        found = {}
        report = Counter(records=len(self.records))
        reasons, rejected, applied = Counter(), [], set()
        for record in self.records:
            index = by_id.get(record["id"]) if record["id"] is not None else None
            named = index is not None
            if index is None and record["point"] is not None:
                x, y = record["point"]
                if bbox is not None and not (bbox[0] <= x <= bbox[2] and bbox[1] <= y <= bbox[3]):
                    report["outside"] += 1
                    continue
                hits = tree.query(Point(x, y), predicate="covered_by")
                if len(hits) > 1:
                    report["ambiguous"] += 1
                    continue
                index = int(hits[0]) if len(hits) else None
            if index is None:
                report["unmatched"] += 1
                continue
            report["matched"] += 1
            feature = features[index]
            if reason := self.check(feature, record, named):
                reasons[reason["reason"]] += 1
                rejected.append(
                    dict(
                        id=feature["id"],
                        record=record["id"] or "point {:.6f},{:.6f}".format(*record["point"]),
                        reference=record["reference"],
                        **reason,
                    )
                )
                continue
            applied.add(feature["id"])
            merged = found.setdefault(feature["id"], Supplied())
            merged.traced = self.traced
            for field, entry in record["facts"].items():
                if field not in merged or EVIDENCE.index(entry["status"]) <= EVIDENCE.index(merged[field]["status"]):
                    merged[field] = self._conflict(feature, entry) if field == "floors" else entry
        report["buildings"] = len(found)
        counts = {key: report.get(key, 0) for key in ("records", "matched", "unmatched", "ambiguous", "outside", "buildings")}
        if rejected:
            rejected.sort(key=lambda row: (row["id"], row["record"], row["reason"]))
            counts["rejected"] = len(rejected)
            counts["rejected_by"] = {reason: reasons[reason] for reason in REASONS if reasons[reason]}
            counts["rejected_by_basis"] = {
                basis: n for basis in BASES if (n := sum(1 for row in rejected if row["basis"] == basis))
            }
            if parts := sum(1 for row in rejected if row["reason"] == "smaller-part" and row["id"] in applied):
                counts["parts"] = parts
            listed = self.checks["listed_rejections"]
            if listed:
                counts["rejected_records"] = rejected[:listed]
            if len(rejected) > listed:
                counts["rejected_unlisted"] = len(rejected) - listed
        return found, counts

    def credits(self, used):
        """Scene source credits for the sources behind the facts that were used."""
        credits = []
        for key in sorted(used):
            entry = self.sources[key]
            credit = dict(name=entry["name"], url=entry.get("url") or f"urn:tyaicoon:facts:{key}")
            if licence := entry.get("license") or entry.get("licence"):
                credit["license"] = licence
            if entry.get("retrieved"):
                credit["date"] = entry["retrieved"]
            credits.append(credit)
        return credits


def mapped_fact(props, field):
    """(value, status) the map already gives a building for a fact, or None."""
    if field == "wall":
        value = (props.get("finish") or {}).get("wall_material")
        return (value, MAPPED_STATUS) if value else None
    if field == "floors":
        value = props.get("floors")
        return (value, MAPPED_STATUS) if isinstance(value, int) and not isinstance(value, bool) else None
    if field == "year_built":
        value = props.get("year_built")
        if isinstance(value, int) and not isinstance(value, bool):
            return value, props.get("year_built_status") or MAPPED_STATUS
    return None


def resolve(props, entries):
    """The supplied facts that stand for a building: a fact from the file wins over the mapped one only when its
    status is at least as good (mapped tags count as Observed). In the order of FIELDS."""
    winners = {}
    for field in FIELDS:
        entry = entries.get(field) if entries else None
        if entry is None:
            continue
        mapped = mapped_fact(props, field)
        if mapped is not None and EVIDENCE.index(entry["status"]) > EVIDENCE.index(mapped[1]):
            continue
        winners[field] = entry
    return winners


def used_facts(winners, keys):
    """The supplied facts a rule read: those behind the rule facts named in its conditions."""
    return [field for key in keys for field in USED_BY.get(key, ()) if field in winners]


def record_year(props, winners, sources):
    """Where the engine and the game read the construction year: `year_built`, with its status and source."""
    entry = winners.get("year_built")
    if entry is None:
        return
    props["year_built"] = entry["value"]
    props["year_built_status"] = entry["status"]
    source = sources.get(entry.get("source"), {})
    if source.get("url"):
        props["year_source"] = source["url"]
    else:
        props.pop("year_source", None)


def load(path):
    return Facts(json.loads(path.read_text(encoding="utf-8")), path.name)


def load_for(context):
    """The facts named by `building_facts_file` in the configuration, else None."""
    name = context.config.get("building_facts_file")
    if not name:
        return None
    path = context.reference(name)
    return Facts(json.loads(path.read_text(encoding="utf-8")), str(name))


def metrics(features):
    """Buildings per supplied fact and status, from the facts the scene kept."""
    counts = {}
    for feature in features:
        for field, entry in (feature["properties"].get("fabric") or {}).get("facts", {}).items():
            counts.setdefault(field, Counter())[entry["status"]] += 1
    return {
        field: {status: counts[field][status] for status in EVIDENCE if counts[field][status]}
        for field in FIELDS
        if field in counts
    }
