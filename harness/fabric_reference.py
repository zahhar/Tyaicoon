# SPDX-License-Identifier: GPL-3.0-or-later
"""Reference places: buildings and streets a city has reviewed and accepted, with the families expected there.

A city lists them in a JSON file (`fabric_reference_file` in an area configuration, `fabric_reference` in the refine
settings, `--reference` of `./city fabric-review`). A check compares a built scene or a refined atlas with the file
and fails on any mismatch, so a rule or a data source that changes an accepted place cannot pass unnoticed.

```json
{
  "version": 1,
  "buildings": [{"id": "building-osm-way-1001", "family": "plaster", "note": "Corner house, checked on site"}],
  "streets": [{"street": "Linden Row", "family": ["plaster", "rendered"], "min": 12}]
}
```

A building is named by its feature id and compared with its fabric record, whatever decided it. A street is the
street of the building's address (the `street` fact of the city facts when a bundle is given, else the address label of
the building's activity record without its house number). A street entry may name a `context` (a name or a list) to
tell apart streets that share a name. Every rule-decided building on the street must have one of the allowed families,
and `min` is the fewest such buildings the street may have, each counted once. Buildings the rules do not decide (an own
model, a reviewed roof plan, an education family, no fabric record) are skipped and counted. An entry that matches no
building is reported, and fails in strict mode.

A city's file lists the whole city, so a check of a single district scene is `partial`: it compares the families of the
buildings that are there, skips `min` (a street cut by the district edge has fewer buildings) and does not report an
entry that matches nothing (it belongs to another district). It says which `min` it did not check. The refine pass and a
review of a whole atlas are not partial and keep enforcing both.
"""

import json
import unicodedata
from pathlib import Path

from .city_classify import WALL_PALETTES
from .visible_fabric import EDUCATION

# Every family a scene may carry: the ones the renderer paints (its palettes, checked against the game's source), not
# only the families the rules choose, so an education family can be listed.
FAMILIES = tuple(WALL_PALETTES)
FILE_KEYS = {"version", "note", "buildings", "streets"}
BUILDING_KEYS = {"id", "family", "note"}
STREET_KEYS = {"street", "family", "context", "min", "note"}


def street_key(name):
    """A street name as compared: normalised, case-folded, single spaces."""
    return " ".join(unicodedata.normalize("NFC", name).casefold().split())


def street_of_label(label):
    """The street of an address label ("Linden Row 12" is "Linden Row"): the label without its house number."""
    head, _, last = label.strip().rpartition(" ")
    return head.strip() if head and last[:1].isdigit() else label.strip()


def street_of(props):
    """The street of a building's own address, from the activity record the build stored, or None."""
    for record in (props.get("activity") or {}).get("addresses", []):
        if isinstance(record, dict) and record.get("label"):
            return street_of_label(record["label"])
    return None


def _families(value, where):
    values = [value] if isinstance(value, str) else value
    if not isinstance(values, list) or not values or not all(isinstance(v, str) for v in values):
        raise ValueError(f"{where}: family must be a name or a non-empty list of names")
    if bad := next((v for v in values if v not in FAMILIES), None):
        raise ValueError(f"{where}: unknown family {bad!r}. Known: {', '.join(FAMILIES)}")
    return tuple(values)


def _names(value, where, key):
    values = [value] if isinstance(value, str) else value
    if not isinstance(values, list) or not values or not all(isinstance(v, str) and v for v in values):
        raise ValueError(f"{where}: {key} must be a name or a non-empty list of names")
    return tuple(values)


def load(document, source="reference"):
    """The checked reference: {buildings: {id: families}, streets: [entry]}, an entry being (name, key, families, min,
    contexts)."""
    if not isinstance(document, dict) or document.get("version") != 1:
        raise ValueError(f"{source}: expected an object with version 1")
    if bad := set(document) - FILE_KEYS:
        raise ValueError(f"{source}: unknown key {sorted(bad)[0]!r}")
    buildings, streets = {}, []
    for index, entry in enumerate(document.get("buildings", [])):
        where = f"{source} buildings[{index}]"
        if not isinstance(entry, dict) or set(entry) - BUILDING_KEYS:
            raise ValueError(f"{where}: expected an object with {', '.join(sorted(BUILDING_KEYS))}")
        if not isinstance(entry.get("id"), str) or not entry["id"]:
            raise ValueError(f"{where}: id must be text")
        if entry["id"] in buildings:
            raise ValueError(f"{where}: building {entry['id']!r} is listed twice")
        buildings[entry["id"]] = _families(entry.get("family"), where)
    seen = set()
    for index, entry in enumerate(document.get("streets", [])):
        where = f"{source} streets[{index}]"
        if not isinstance(entry, dict) or set(entry) - STREET_KEYS:
            raise ValueError(f"{where}: expected an object with {', '.join(sorted(STREET_KEYS))}")
        name = entry.get("street")
        if not isinstance(name, str) or not street_key(name):
            raise ValueError(f"{where}: street must be text")
        contexts = _names(entry["context"], where, "context") if "context" in entry else None
        identity = (street_key(name), frozenset(contexts or ()))
        if identity in seen:
            raise ValueError(f"{where}: street {name!r} is listed twice" + (" for these contexts" if contexts else ""))
        seen.add(identity)
        least = entry.get("min")
        if least is not None and (not isinstance(least, int) or isinstance(least, bool) or least < 1):
            raise ValueError(f"{where}: min must be a whole number of at least 1")
        streets.append((name, street_key(name), _families(entry.get("family"), where), least, contexts))
    if not buildings and not streets:
        raise ValueError(f"{source}: list at least one building or street")
    return dict(buildings=buildings, streets=streets, has_streets=bool(streets))


def load_file(path):
    return load(json.loads(path.read_text(encoding="utf-8")), path.name)


def street_names(reference):
    """The street keys a reference lists (to limit what is read from a facts bundle)."""
    return {entry[1] for entry in reference["streets"]}


def bundle_streets(facts_dir, keys=None):
    """{building id: street name} from the `street` facts of a city facts bundle (a directory of facts-*.json).
    `keys` limits the answer to the streets (as street_key gives them) a reference lists."""
    found = {}
    for path in sorted(Path(facts_dir).glob("facts-*.json")):
        for ident, thing in json.loads(path.read_text(encoding="utf-8"))["things"].items():
            name = ((thing.get("street") or {}).get("value") or {}).get("name")
            if ident.startswith("building-") and name and (keys is None or street_key(name) in keys):
                found[ident] = name
    return found


def rule_decided(props, model=False):
    """True when the rules decided the building's family: it has a fabric record that is not an education family and
    no own model or reviewed roof plan stands in front of it."""
    fabric = props.get("fabric") or {}
    return bool(
        fabric.get("family")
        and not model
        and not props.get("roof_plan")
        and fabric.get("rule") != "education"
        and fabric["family"] not in EDUCATION
    )


class Check:
    """Compares buildings with a reference. Feed every building with `see`, then read `result`."""

    def __init__(self, reference, streets=None, partial=False):
        self.reference = reference
        self.partial = partial
        self.streets = streets or {}  # {building id: street name} from a facts bundle; the address label is the fallback
        self.entries = [
            dict(label=name + (f" (context {', '.join(contexts)})" if contexts else ""), families=families, least=least,
                 contexts=contexts, ids=set())
            for name, _, families, least, contexts in reference["streets"]
        ]
        self.by_street = {}
        for index, (_, key, *_rest) in enumerate(reference["streets"]):
            self.by_street.setdefault(key, []).append(index)
        self.found = {}  # building id: has a fabric record
        self.skipped = {entry["label"]: set() for entry in self.entries}  # buildings the rules did not decide
        self.mismatches = {}

    def see(self, ident, props, model=False):
        """One building of the scene: its feature id and its properties. `model` says it has an own architecture
        model."""
        fabric = props.get("fabric") or {}
        family = fabric.get("family")
        wanted = self.reference["buildings"].get(ident)
        if wanted is not None:
            self.found[ident] = bool(family)
            if family and family not in wanted:
                self._add(ident, "building", wanted, family, fabric)
        if not self.by_street:
            return
        name = self.streets.get(ident) or street_of(props)
        if not name:
            return
        decided = rule_decided(props, model)
        for index in self.by_street.get(street_key(name), ()):
            entry = self.entries[index]
            if entry["contexts"] and fabric.get("context") not in entry["contexts"]:
                continue
            if not decided:
                self.skipped[entry["label"]].add(ident)
                continue
            entry["ids"].add(ident)
            if family not in entry["families"]:
                self._add(ident, f"street {entry['label']}", entry["families"], family, fabric)

    def _add(self, ident, place, expected, actual, fabric):
        self.mismatches[(ident, place)] = dict(
            id=ident, place=place, expected=list(expected), actual=actual, rule=fabric.get("rule")
        )

    def not_rule_decided(self):
        """{street entry: buildings skipped because the rules did not decide them}, for the entries that skipped any."""
        return {label: len(ids) for label, ids in self.skipped.items() if ids}

    def min_not_checked(self):
        """The street entries whose `min` a partial check did not enforce, as (label, min); none for a whole check."""
        return [(entry["label"], entry["least"]) for entry in self.entries if self.partial and entry["least"] is not None]

    def result(self):
        """(mismatches, unmatched): the buildings that differ, with their rules, and the entries that checked nothing
        (phrased for the reader). A street with fewer buildings than its `min` is a mismatch as well. A partial check
        has no `min` and no entry that checked nothing (see `min_not_checked`)."""
        mismatches = sorted(self.mismatches.values(), key=lambda row: (row["place"], row["id"]))
        unmatched = []
        for ident in self.reference["buildings"]:
            if ident not in self.found:
                if not self.partial:
                    unmatched.append(f"building {ident} matches no building")
            elif not self.found[ident]:
                unmatched.append(f"building {ident} has no fabric record (an own model, say), so its family is not checked")
        for entry in self.entries:
            if self.partial:
                continue
            count = len(entry["ids"])
            if count == 0:
                unmatched.append(f"street {entry['label']} matches no rule-decided building")
            if entry["least"] is not None and count < entry["least"]:
                mismatches.append(
                    dict(
                        id="-",
                        place=f"street {entry['label']}",
                        expected=f"at least {entry['least']} buildings",
                        actual=f"{count} found",
                        rule=None,
                    )
                )
        return mismatches, unmatched


def render(mismatches, unmatched, strict=False, skipped=None, not_checked=None, partial=False):
    """The readable lines of a check: every mismatch with building, expected, actual and rule, then the entries that
    checked nothing and the buildings the rules did not decide. A partial check lists the `min` it did not enforce
    (`not_checked`, see Check.min_not_checked)."""
    lines = []
    if mismatches:
        lines.append(f"Reference mismatches ({len(mismatches)}): place, building, expected, actual, rule")
        for row in mismatches:
            expected = row["expected"] if isinstance(row["expected"], str) else " or ".join(row["expected"])
            lines.append(f"  {row['place']}, {row['id']}, {expected}, {row['actual'] or 'no fabric'}, {row['rule'] or '-'}")
    for entry in unmatched:
        lines.append(f"{'Error' if strict else 'Warning'}: reference {entry}")
    if skipped:
        lines.append(
            "Not rule-decided, so not checked: " + ", ".join(f"{label} {n}" for label, n in sorted(skipped.items()))
        )
    if not_checked:
        lines.append(
            "Not checked in a partial scene: min of "
            + ", ".join(f"{label} ({least})" for label, least in not_checked)
        )
    if not mismatches and not unmatched:
        lines.append(
            "Reference: every listed building and street matches (partial scene: only the buildings present are checked)"
            if partial
            else "Reference: every listed building and street matches"
        )
    return "\n".join(lines)


def failed(mismatches, unmatched, strict):
    return bool(mismatches or (strict and unmatched))
