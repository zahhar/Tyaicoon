# SPDX-License-Identifier: GPL-3.0-or-later
"""The change table of the refine `fabric` pass: what moved, under which rule, and whether the city allowed it.

A transition is a building whose family or context changed. The table groups them by new context, old context, old
family, new family and deciding rule, with counts. Inside a reviewed context a change that keeps the family (the rule,
evidence or roof changed) is a transition as well, with `from` equal to `to`. The refine settings may declare the transitions a run is allowed to
make (`fabric_transitions`); in strict mode any other transition, or one over its `max`, fails the run. For each
transition of at least `min` buildings the pass also writes a seeded random sample with a game camera link, so a person
can look at the buildings before anything is published (`fabric_samples`).

```json
{
  "fabric_transitions": [
    {"context": "market", "from": "hall", "to": "shopfront", "rule": "shop-small", "max": 40},
    {"from": "brick", "to": ["brick", "plaster"]}
  ],
  "fabric_samples": {"min": 25, "size": 20, "seed": "review-1", "base_url": "https://example.org/city/"}
}
```
"""

import hashlib
from collections import Counter

from .building_fabric import FAMILIES

TRANSITION_KEYS = {"context", "from_context", "from", "to", "rule", "max", "note"}
SAMPLE_KEYS = {"min", "size", "seed", "base_url", "camera"}
CAMERA_KEYS = {"distance_m", "heading_deg", "tilt_deg"}
DEFAULT_SAMPLES = dict(min=25, size=20, seed="fabric", camera=dict(distance_m=90, heading_deg=0, tilt_deg=55))
# Keys of a fabric record that only say where a decision came from. A record that gains or loses them and nothing else
# is a provenance change: written to the scene, counted apart and never gated.
PROVENANCE = ("use", "basis")
# Notes inside a supplied fact entry that are bookkeeping as well.
NOTES = ("conflict", "unread")
# The columns of a row, in the order the table lists them.
KEY = ("context", "from_context", "from", "to", "rule")


def _names(value, where, key, known=None):
    values = [value] if isinstance(value, str) else value
    if not isinstance(values, list) or not values or not all(isinstance(v, str) and v for v in values):
        raise ValueError(f"{where}: {key} must be a name or a non-empty list of names")
    if known and (bad := next((v for v in values if v not in known), None)):
        raise ValueError(f"{where}: unknown family {bad!r}. Known: {', '.join(known)}")
    return frozenset(values)


def load_transitions(entries, source="fabric_transitions"):
    """The allowed transitions: a list of objects with optional context, from_context, from, to and rule (a name or
    a list each; absent means any) and an optional max count and note. None when the settings declare none."""
    if entries is None:
        return None
    if not isinstance(entries, list):
        raise ValueError(f"{source} must be a list")
    allowed = []
    for index, entry in enumerate(entries):
        where = f"{source}[{index}]"
        if not isinstance(entry, dict) or set(entry) - TRANSITION_KEYS:
            raise ValueError(f"{where}: expected an object with {', '.join(sorted(TRANSITION_KEYS))}")
        least = entry.get("max")
        if least is not None and (not isinstance(least, int) or isinstance(least, bool) or least < 0):
            raise ValueError(f"{where}: max must be a whole number of at least 0")
        if "note" in entry and not isinstance(entry["note"], str):
            raise ValueError(f"{where}: note must be text")
        match = {
            key: _names(entry[key], where, key, FAMILIES if key in {"from", "to"} else None)
            for key in KEY
            if key in entry
        }
        allowed.append(dict(match=match, max=least))
    return allowed


def load_samples(block, source="fabric_samples"):
    if block is None:
        return dict(DEFAULT_SAMPLES)
    if not isinstance(block, dict) or set(block) - SAMPLE_KEYS:
        raise ValueError(f"{source}: expected an object with {', '.join(sorted(SAMPLE_KEYS))}")
    settings = dict(DEFAULT_SAMPLES, **{k: v for k, v in block.items() if k != "camera"})
    for key in ("min", "size"):
        if not isinstance(settings[key], int) or isinstance(settings[key], bool) or settings[key] < 1:
            raise ValueError(f"{source}: {key} must be a whole number of at least 1")
    if not isinstance(settings["seed"], (str, int)) or isinstance(settings["seed"], bool):
        raise ValueError(f"{source}: seed must be text or a whole number")
    if "base_url" in block and not isinstance(block["base_url"], str):
        raise ValueError(f"{source}: base_url must be text")
    camera = block.get("camera", {})
    if not isinstance(camera, dict) or set(camera) - CAMERA_KEYS:
        raise ValueError(f"{source}: camera takes {', '.join(sorted(CAMERA_KEYS))}")
    settings["camera"] = dict(DEFAULT_SAMPLES["camera"], **camera)
    distance, tilt = settings["camera"]["distance_m"], settings["camera"]["tilt_deg"]
    numbers = [v for v in settings["camera"].values() if isinstance(v, (int, float)) and not isinstance(v, bool)]
    if len(numbers) != 3 or distance <= 0 or not 0 <= tilt <= 89:
        raise ValueError(f"{source}: camera needs a distance above 0 and a tilt from 0 to 89 degrees")
    return settings


def substance(fabric):
    """A fabric record without its bookkeeping: the `use` and `basis` provenance keys and the `conflict` note of each
    supplied fact (`conflict`, `unread`). What is left is the decision (family, context, rule, variant, roof, evidence, ...) and the facts
    that stand, so two records with the same substance are the same decision."""
    kept = {key: value for key, value in fabric.items() if key not in PROVENANCE}
    if isinstance(kept.get("facts"), dict):
        kept["facts"] = {
            field: {key: value for key, value in entry.items() if key not in NOTES} if isinstance(entry, dict) else entry
            for field, entry in kept["facts"].items()
        }
    return kept


class Changes:
    """What the pass did, building by building. `see` every building it decided, `change` each one that moved."""

    def __init__(self):
        self.decided = 0
        self.other = 0  # records that changed in rule, roof, evidence or facts but not in family or context
        self.provenance = 0  # records that only gained or lost provenance keys (use, basis, conflict note)
        self.moves = Counter()
        self.kept = Counter()  # the same, inside a reviewed context: listed, and gated like a transition
        self.members = {}
        self.reviewed = frozenset()
        self.skipped = Counter()  # decisions the reviewed contexts refused each rule, over every district

    def decide(self, count=1):
        self.decided += count

    def add_provenance(self):
        """One building whose record changed only in provenance keys (see `substance`): not a change, not gated."""
        self.provenance += 1

    def record(self, feature, point, old, new, window=None):
        """One building whose record changed. `old` and `new` are its fabric records before and after."""
        if old.get("family") == new.get("family") and old.get("context") == new.get("context"):
            if new.get("context") in self.reviewed:
                key = tuple(
                    value or "-"
                    for value in (
                        new.get("context"),
                        new.get("family"),
                        old.get("rule"),
                        new.get("rule"),
                        old.get("evidence"),
                        new.get("evidence"),
                        old.get("roof"),
                        new.get("roof"),
                    )
                )
                self.kept[key] += 1
            else:
                self.other += 1
            return
        key = (
            new.get("context") or "-",
            old.get("context") or "-",
            old.get("family") or "-",
            new.get("family") or "-",
            new.get("rule") or "-",
        )
        self.moves[key] += 1
        address = ((feature["properties"].get("activity") or {}).get("addresses") or [{}])[0].get("label")
        self.members.setdefault(key, []).append(
            dict(id=feature["id"], district=window, address=address, lon=round(point.x, 6), lat=round(point.y, 6))
        )

    def record_rows(self):
        """Buildings inside a reviewed context whose family stayed but whose rule, evidence or roof changed. They take
        part in the gate as transitions with `from` equal to `to`, so the same entries cover them."""
        return [
            dict(
                kind="record",
                context=context,
                from_context=context,
                **{"from": family},
                to=family,
                rule=rule,
                from_rule=old_rule,
                from_evidence=old_evidence,
                to_evidence=evidence,
                from_roof=old_roof,
                to_roof=roof,
                count=count,
                reviewed=True,
            )
            for (context, family, old_rule, rule, old_evidence, evidence, old_roof, roof), count in sorted(self.kept.items())
        ]

    def all_rows(self):
        return self.rows() + self.record_rows()

    def in_reviewed(self, key):
        return key[0] in self.reviewed or key[1] in self.reviewed

    def rows(self):
        return [
            dict(zip(KEY, key), count=count, reviewed=self.in_reviewed(key))
            for key, count in sorted(self.moves.items())
        ]


def _row_matches(entry, row):
    return all(row[key] in names for key, names in entry["match"].items())


def judge(rows, allowed, reviewed=frozenset()):
    """Mark each row with the entry that covers it and list the failures: (rows, failures). A row is covered by the
    first matching entry with room left under its `max`. A row inside a reviewed context is covered only by an entry
    that names `context` or `from_context`, so a broad entry cannot let a reviewed place change. Without declared
    transitions nothing is judged (`allowed` is None)."""
    if allowed is None:
        return rows, []
    used, failures = Counter(), []
    for row in rows:
        matching = [
            (index, entry)
            for index, entry in enumerate(allowed)
            if _row_matches(entry, row)
            and (not row["reviewed"] or {"context", "from_context"} & set(entry["match"]))
        ]
        fitting = [(i, e) for i, e in matching if e["max"] is None or used[i] + row["count"] <= e["max"]]
        if fitting:
            used[fitting[0][0]] += row["count"]
            row["entry"] = fitting[0][0]
            continue
        row["entry"] = None
        if matching:
            index, entry = matching[0]
            failures.append(dict(row, reason=f"over its max of {entry['max']} (entry {index})"))
        else:
            reason = "inside a reviewed context and no entry names it" if row["reviewed"] else "not allowed"
            failures.append(dict(row, reason=reason))
    return rows, failures


def _line(row):
    context = row["context"] if row["context"] == row["from_context"] else f"{row['from_context']}->{row['context']}"
    return f"  {row['count']:>6}  {context:<22} {row['from']} -> {row['to']:<12} {row['rule']}"


def _record_line(row):
    changes = [f"rule {row['from_rule']} -> {row['rule']}", f"evidence {row['from_evidence']} -> {row['to_evidence']}"]
    if row["from_roof"] != row["to_roof"]:
        changes.append(f"roof {row['from_roof']} -> {row['to_roof']}")
    return f"  {row['count']:>6}  {row['context']:<22} {row['from']} kept: " + ", ".join(changes)


def render(changes, rows, failures, allowed):
    """The readable table the run prints first."""
    transitions = [r for r in rows if r.get("kind") != "record"]
    records = [r for r in rows if r.get("kind") == "record"]
    where = " outside reviewed contexts" if changes.reviewed else ""
    lines = [
        f"Fabric changes: {sum(r['count'] for r in transitions)} buildings changed family or context "
        f"(of {changes.decided} decided; {changes.other} more changed only in rule, roof, evidence or facts{where}"
        + (
            f"; {changes.provenance} more only gained provenance keys, which are written but not gated"
            if changes.provenance
            else ""
        )
        + ")",
        "  count  context                family change           rule",
    ]
    lines.extend(_line(r) for r in transitions if not r["reviewed"])
    if not transitions:
        lines.append("  none")
    if changes.reviewed:
        lines.append(f"Inside reviewed contexts ({', '.join(sorted(changes.reviewed))}):")
        lines.extend(_line(r) for r in transitions if r["reviewed"])
        if not any(r["reviewed"] for r in transitions):
            lines.append("  none")
        lines.append("Inside reviewed contexts, family kept (count, context, family, what changed):")
        lines.extend(_record_line(r) for r in records)
        if not records:
            lines.append("  none")
        skipped = ", ".join(f"{rule} {n}" for rule, n in sorted(changes.skipped.items())) or "none"
        lines.append(f"Refused in reviewed contexts (decisions skipped per rule): {skipped}")
    if allowed is None:
        lines.append("No fabric_transitions declared: nothing is gated.")
    elif failures:
        lines.append(f"Transitions the settings do not allow ({sum(f['count'] for f in failures)} buildings):")
        lines.extend((_record_line(f) if f.get("kind") == "record" else _line(f)) + f"   [{f['reason']}]" for f in failures)
    else:
        lines.append("Every transition is allowed by fabric_transitions.")
    return "\n".join(lines)


def document(changes, rows, failures, allowed):
    """The `fabric-changes.json` file."""
    transitions = [r for r in rows if r.get("kind") != "record"]
    result = dict(
        version=1,
        decided=changes.decided,
        changed=sum(r["count"] for r in transitions),
        changed_other=changes.other,
        reviewed_contexts=sorted(changes.reviewed),
        reviewed_skipped=dict(sorted(changes.skipped.items())),
        gated=allowed is not None,
        transitions=transitions,
        record_changes=[r for r in rows if r.get("kind") == "record"],
    )
    if changes.provenance:
        result["provenance_added"] = changes.provenance
    if allowed is not None:
        result["failures"] = failures
    return result


def _order(seed, key, ident):
    return hashlib.sha256(f"{seed}|{'|'.join(key)}|{ident}".encode()).hexdigest()


def camera(lon, lat, settings):
    """The `cam` value the game reads (lon,lat,distance_m,heading_deg,tilt_deg), formatted as the game writes it."""
    view = settings["camera"]
    return ",".join(
        [f"{lon:.5f}", f"{lat:.5f}", str(round(view["distance_m"])), str(round(view["heading_deg"]) % 360), str(round(view["tilt_deg"]))]
    )


def samples(changes, settings):
    """A seeded sample of every transition of at least `min` buildings. The order depends only on the seed, the
    transition and the building id, so a repeated run over the same input gives the same sheet."""
    sheet = []
    for key, count in sorted(changes.moves.items()):
        if count < settings["min"]:
            continue
        chosen = sorted(changes.members[key], key=lambda m: _order(settings["seed"], key, m["id"]))[: settings["size"]]
        base = settings.get("base_url", "")
        entries = []
        for member in sorted(chosen, key=lambda m: m["id"]):
            value = camera(member["lon"], member["lat"], settings)
            link = f"{base}{'&' if '?' in base else '?'}cam={value}"
            entries.append(dict(member, cam=value, link=link))
        sheet.append(dict(zip(KEY, key), count=count, reviewed=changes.in_reviewed(key), buildings=entries))
    return dict(
        version=1, seed=settings["seed"], min=settings["min"], size=settings["size"], transitions=sheet
    )


def samples_markdown(sheet):
    lines = [
        "# Fabric change samples",
        "",
        f"A seeded sample of up to {sheet['size']} buildings for each transition of at least {sheet['min']} "
        f"buildings (seed `{sheet['seed']}`). Open each link in the game and look before publishing.",
    ]
    if not sheet["transitions"]:
        lines += ["", f"No transition reached {sheet['min']} buildings."]
    for entry in sheet["transitions"]:
        context = entry["context"] if entry["context"] == entry["from_context"] else f"{entry['from_context']} to {entry['context']}"
        lines += [
            "",
            f"## {entry['from']} to {entry['to']}, rule {entry['rule']}, context {context}"
            + (" (reviewed)" if entry["reviewed"] else ""),
            "",
            f"{entry['count']} buildings, {len(entry['buildings'])} shown.",
            "",
            "| Building | Address | Longitude, latitude | View |",
            "| --- | --- | --- | --- |",
        ]
        for b in entry["buildings"]:
            lines.append(f"| {b['id']} | {b['address'] or ''} | {b['lon']}, {b['lat']} | [{b['cam']}]({b['link']}) |")
    return "\n".join(lines) + "\n"
