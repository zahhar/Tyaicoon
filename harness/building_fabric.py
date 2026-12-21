# SPDX-License-Identifier: GPL-3.0-or-later
"""Assign illustrative architectural families without changing the source measurements."""

import functools
import json
import math
import re
from collections import Counter, namedtuple
from pathlib import Path

from shapely import affinity
from shapely.geometry import LineString, Point, Polygon, shape
from shapely.prepared import prep

from .building_facts import EVIDENCE, load_for, record_year, resolve, used_facts, weakest
from .building_facts import metrics as facts_metrics
from .building_form import FORMS, classify_forms
from .building_form import thresholds as form_thresholds
from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon
from .ordinary_defaults import DEFAULT_ROOFS, Defaults  # noqa: F401  (DEFAULT_ROOFS: the built-in roof of a family)

RESIDENTIAL = {"apartments", "residential", "dormitory", "house", "detached", "terrace", "semidetached_house"}
FAMILIES = ("plaster", "brick", "timber", "panel", "office", "hall", "service", "canopy", "shopfront", "rendered")
LISTS = ("kind", "use", "context", "form", "era", "wall", "finish", "height_status")
BOOLEANS = ("attached", "renovated", "finish_differs", "floors_conflict")
RANGES = ("height_m", "area_m2", "floors", "year", "depth_m", "length_m")
RULE_KEYS = {"id", "when", "family", "variant", "roof", "evidence", "review", "reference", "note", "after"}
ZONE_KEYS = {"context", "bbox", "polygon", "note", "source"}
REVIEWED_KEYS = {"contexts", "allow", "note"}
VARIANT_KEYS = {"family", "label", "palette", "roof", "reference"}
BOUNDS = ("gte", "gt", "lte", "lt")
# A rule whose `roof` is this changes the family only: the roof is the one the fallback would have given.
KEEP = "keep"
BUILTIN_RULES = Path(__file__).with_name("fabric_rules.json")
Rule = namedtuple("Rule", "id conditions family variant roof evidence review after")


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _condition(key, value, where, eras, contexts):
    base = key.removeprefix("not_")
    if base in BOOLEANS:
        values = [value] if isinstance(value, bool) else value
        if not isinstance(values, list) or not values or not all(isinstance(v, bool) for v in values):
            raise ValueError(f"{where}: {key} must be a non-empty list of true and false")
        return ("not_in" if key.startswith("not_") else "in", base, frozenset(values))
    if base in LISTS:
        values = [value] if isinstance(value, str) else value
        if not isinstance(values, list) or not values or not all(isinstance(v, str) for v in values):
            raise ValueError(f"{where}: {key} must be a non-empty list of names")
        if base == "form" and (bad := set(values) - set(FORMS)):
            raise ValueError(f"{where}: unknown form {sorted(bad)[0]!r}")
        if base == "era" and (bad := set(values) - set(eras)):
            raise ValueError(f"{where}: unknown era {sorted(bad)[0]!r}")
        if base == "height_status" and (bad := set(values) - set(EVIDENCE)):
            raise ValueError(
                f"{where}: unknown height status {sorted(bad)[0]!r}. Known: {', '.join(EVIDENCE)}"
            )
        if base == "context" and contexts is not None and not key.startswith("not_"):
            if bad := set(values) - contexts:
                raise ValueError(
                    f"{where}: context {sorted(bad)[0]!r} is never assigned by a zone or a default"
                )
        return ("not_in" if key.startswith("not_") else "in", base, frozenset(values))
    if key in RANGES:
        if isinstance(value, list):
            if len(value) != 2:
                raise ValueError(f"{where}: {key} needs [from, to]")
            bounds = dict(gte=value[0], lte=value[1])
        elif isinstance(value, dict) and value and set(value) <= set(BOUNDS):
            bounds = value
        else:
            raise ValueError(f"{where}: {key} must be [from, to] or an object with {', '.join(BOUNDS)}")
        if any(v is not None and not _number(v) for v in bounds.values()):
            raise ValueError(f"{where}: {key} bounds must be numbers or null")
        lows = [bounds.get("gte"), bounds.get("gt")]
        highs = [bounds.get("lte"), bounds.get("lt")]
        if any(a is not None and b is not None and a > b for a in lows for b in highs):
            raise ValueError(f"{where}: {key} range is empty")
        return ("range", key, tuple(bounds.get(name) for name in BOUNDS))
    raise ValueError(f"{where}: unknown condition {key!r}")


def _text(value, where, key):
    if value is not None and not isinstance(value, str):
        raise ValueError(f"{where}: {key} must be text")


def _compile_rule(rule, source, eras=(), variants=None, contexts=None, anchors=None):
    if not isinstance(rule, dict) or not isinstance(rule.get("id"), str) or not rule["id"]:
        raise ValueError(f"{source}: every rule needs a text id")
    where = f"{source} rule {rule['id']!r}"
    if bad := set(rule) - RULE_KEYS:
        raise ValueError(f"{where}: unknown key {sorted(bad)[0]!r}")
    if ("family" in rule) == ("variant" in rule):
        raise ValueError(f"{where}: give exactly one of family and variant")
    if "family" in rule and rule["family"] not in FAMILIES:
        raise ValueError(f"{where}: unknown family {rule['family']!r}. Known: {', '.join(FAMILIES)}")
    if "variant" in rule and rule["variant"] not in (variants or {}):
        raise ValueError(f"{where}: unknown variant {rule['variant']!r}")
    if rule.get("evidence") not in EVIDENCE:
        raise ValueError(f"{where}: evidence must be one of {', '.join(EVIDENCE)}")
    if "roof" in rule and rule["roof"] != KEEP:
        _roof(rule["roof"], where)
    for key in ("reference", "note"):
        _text(rule.get(key), where, key)
    if "after" in rule and (anchors is None or rule["after"] not in anchors):
        known = (
            ", ".join(sorted(anchors))
            if anchors
            else "none: the built-in rules are dropped or not allowed here"
        )
        raise ValueError(
            f"{where}: after names {rule['after']!r}, which is not a built-in rule. Known: {known}"
        )
    if not isinstance(rule.get("when", {}), dict):
        raise ValueError(f"{where}: when must be an object")
    conditions = tuple(
        _condition(key, value, where, eras, contexts) for key, value in sorted(rule.get("when", {}).items())
    )
    return Rule(
        rule["id"],
        conditions,
        rule.get("family"),
        rule.get("variant"),
        rule.get("roof"),
        rule["evidence"],
        bool(rule.get("review")),
        rule.get("after"),
    )


def _roof(value, where):
    from .osm_attributes import ROOF_SHAPES

    if value not in set(ROOF_SHAPES.values()):
        raise ValueError(f"{where}: unknown roof {value!r}")


@functools.lru_cache(maxsize=8)
def _builtin(text):
    document = json.loads(text)
    return tuple(_compile_rule(rule, "built-in") for rule in document["rules"])


def builtin_rules():
    return _builtin(BUILTIN_RULES.read_text())


def _basis(rule, winners, wall):
    """What an exterior decision stood on, for a building a facts file reached: `finish` when the rule read a supplied
    finish, or the wall that the supplied finish agrees with; `structure` when the wall decided although the building
    has a supplied finish no rule takes, or only a supplied wall stands, so the family is a structural fact and not a
    seen exterior. None for a rule that reads neither, and for a mapped wall with no supplied finish."""
    read = {condition[1] for condition in rule.conditions}
    if "finish" in read:
        return "finish"
    if not {"wall", "finish_differs"} & read:
        return None
    if "finish" in winners:
        return "finish" if winners["finish"]["value"] == wall else "structure"
    return "structure" if "wall" in winners else None


def _holds(conditions, facts):
    for op, key, arg in conditions:
        value = facts.get(key)
        if op == "not_in":
            if value in arg:
                return False
        elif value is None:
            return False
        elif op == "in":
            if value not in arg:
                return False
        else:
            gte, gt, lte, lt = arg
            if (
                (gte is not None and value < gte)
                or (gt is not None and value <= gt)
                or (lte is not None and value > lte)
                or (lt is not None and value >= lt)
            ):
                return False
    return True


# Where a supplied use is kept in a scene built before `fabric.use` existed: a dotted property path, and optionally the
# map from the values found there to the uses the rules read (the refine settings `fabric_use_property` and
# `fabric_use_map`). Without a map the value stands as it is.
UseProperty = namedtuple("UseProperty", "path values", defaults=(None,))


def _dig(props, path):
    """The value at a dotted property path (`register.use`), or None."""
    value = props
    for part in path.split("."):
        value = value.get(part) if isinstance(value, dict) else None
    return value


def _known(value):
    return value if isinstance(value, str) and value and value != "unknown" else None


def mapped_use_of(props):
    """The use the map gives a building, as a pure function of properties that a finished scene keeps: the `use` the
    build stored (it reads `building:use` before the type), else the use of the mapped building type. `unknown` is no
    use. It is the same in a build and in a later pass, whatever stage ran in between."""
    if "use" in props:
        return _known(props["use"])
    from .osm_activity import mapped_use

    return _known(mapped_use(props.get("building_type")))


def _property_use(props, use_property):
    """The supplied use a `use_property` (a dotted path or a UseProperty) holds for a building, or None. With a map
    only the values it lists count."""
    if not use_property:
        return None
    path, values = (use_property, None) if isinstance(use_property, str) else use_property
    raw = _dig(props, path)
    return values.get(raw) if values is not None and isinstance(raw, str) else raw


def use_with_basis(props, use_property=None):
    """(use, basis) the rules read, or (None, None). The order is the same in the build and in the refine pass, and
    never reads the activity stage's own use (which is derived from the same map, later):

    1. `supplied`: a host's `use_hint` (`{"use": ...}`, set in a stage before `architecture`), else the use the build
       recorded in `fabric.use`, else the property the refine settings name (`use_property`, a dotted path such as
       `register.use`, with an optional map from its values to uses; for scenes built before `fabric.use` existed);
    2. `mapped`: the use of the map (see mapped_use_of)."""
    hint = props.get("use_hint")
    recorded = (props.get("fabric") or {}).get("use")
    for value in (
        hint.get("use") if isinstance(hint, dict) else None,
        recorded.get("value") if isinstance(recorded, dict) else None,
        _property_use(props, use_property),
    ):
        if _known(value):
            return value, "supplied"
    mapped = mapped_use_of(props)
    return (mapped, "mapped") if mapped else (None, None)


def use_of(props, use_property=None):
    """The use a rule can read (see use_with_basis)."""
    return use_with_basis(props, use_property)[0]


class _Zone:
    def __init__(self, zone, where):
        if (
            not isinstance(zone, dict)
            or not isinstance(zone.get("context"), str)
            or ("bbox" in zone) == ("polygon" in zone)
        ):
            raise ValueError(f"{where}: a zone needs a context and either a bbox or a polygon")
        if bad := set(zone) - ZONE_KEYS:
            raise ValueError(f"{where}: unknown zone key {sorted(bad)[0]!r}")
        for key in ("note", "source"):
            _text(zone.get(key), where, key)
        self.context = zone["context"]
        self.note, self.source = zone.get("note"), zone.get("source")
        self.bbox = self.polygon = None
        if "bbox" in zone:
            box = zone["bbox"]
            if not isinstance(box, list) or len(box) != 4 or not all(_number(v) for v in box):
                raise ValueError(f"{where}: bbox must be [west, south, east, north]")
            if box[0] > box[2] or box[1] > box[3]:
                raise ValueError(f"{where}: bbox is inverted")
            self.bbox = box
        else:
            ring = zone["polygon"]
            if (
                not isinstance(ring, list)
                or len(ring) < 3
                or not all(isinstance(p, list) and len(p) == 2 and all(_number(v) for v in p) for p in ring)
            ):
                raise ValueError(f"{where}: polygon must be a list of at least three [lon, lat] points")
            polygon = Polygon(ring)
            if not polygon.is_valid or polygon.area == 0:
                raise ValueError(f"{where}: polygon is not a valid area")
            self.polygon = prep(polygon)

    def covers(self, x, y):
        if self.bbox:
            return self.bbox[0] <= x <= self.bbox[2] and self.bbox[1] <= y <= self.bbox[3]
        return self.polygon.covers(Point(x, y))


class Profile:
    """A city's fabric rules (the optional building_fabric_file) over the built-in set.

    `contexts` lists extra context names a host assigns itself (the massing level), so rules may name them."""

    def __init__(self, document=None, source="fabric profile", contexts=()):
        document = document if document is not None else {}
        if not isinstance(document, dict):
            raise ValueError(f"{source}: expected a JSON object")
        self.source = source
        self.default_context = document.get("default_context", "mixed")
        self.explicit_default = "default_context" in document
        if not isinstance(self.default_context, str):
            raise ValueError(f"{source}: default_context must be text")
        self.builtin = builtin_rules() if document.get("builtin_rules", True) else ()
        eras = document.get("eras", [])
        self.eras = self._eras(eras, source)
        self.thresholds = form_thresholds(document.get("forms"))
        self.variants = self._variants(document.get("variants", {}), source)
        self.defaults = Defaults(document.get("defaults"), source)
        self.builtin = self._with_fallback(self.builtin, source)
        self.zones = [_Zone(z, f"{source} zones[{i}]") for i, z in enumerate(document.get("zones", []))]
        self.disabled = self._disabled(document.get("disable_rules", []), source, self.builtin)
        areas = document.get("areas", {})
        if not isinstance(areas, dict):
            raise ValueError(f"{source}: areas must be an object")
        self.areas = {}
        for key, entry in areas.items():
            where = f"{source} area {key!r}"
            if not isinstance(entry, dict):
                raise ValueError(f"{where}: expected an object")
            zones = [_Zone(z, f"{where} zones[{i}]") for i, z in enumerate(entry.get("zones", []))]
            self.areas[key] = dict(
                default=entry.get("default"),
                zones=zones,
                raw=entry,
                disabled=self._disabled(entry.get("disable_rules", []), where, self.builtin),
            )
        known = {self.default_context, *contexts, "mixed"}
        known.update(z.context for z in self.zones)
        for entry in self.areas.values():
            known.update(z.context for z in entry["zones"])
            known.update([entry["default"]] if entry["default"] else [])
        for rule in self.builtin:
            for op, key, names in rule.conditions:
                if key == "context":
                    known.update(names)
        reviewed = document.get("reviewed")
        self.reviewed_contexts, self.reviewed_allow, self.reviewed_note = self._reviewed(reviewed, source, known)
        self.skipped = Counter()
        eras_known = [era["id"] for era in self.eras]

        anchors = {r.id for r in self.builtin}

        def compile_all(rules, where):
            if not isinstance(rules, list):
                raise ValueError(f"{where}: rules must be a list")
            return tuple(_compile_rule(r, where, eras_known, self.variants, known, anchors) for r in rules)

        self.city_rules = compile_all(document.get("rules", []), source)
        self.area_rules = {
            k: compile_all(e["raw"].get("rules", []), f"{source} area {k!r}") for k, e in self.areas.items()
        }
        self._chains = {}
        for area in (None, *self.areas):
            if not any(not r.conditions for r in self.rules_for(area)):
                raise ValueError(
                    f"{source}: no rule without conditions is left as a fallback"
                    + (f" in area {area!r}" if area else "")
                    + ". Add a final rule with no conditions"
                    + (
                        " (builtin_rules is false)"
                        if not self.builtin
                        else " (disable_rules removed the built-in one)"
                    )
                )
        # A built-in rule a profile disables for the whole city leaves its id free for the rule that replaces it.
        kept = [r for r in self.builtin if r.id not in self.disabled]
        ids = [r.id for rules in (self.city_rules, *self.area_rules.values(), kept) for r in rules]
        if duplicate := next((i for i in ids if ids.count(i) > 1), None):
            raise ValueError(f"{source}: rule id {duplicate!r} is used twice")
        if bad := next((name for name in sorted(self.reviewed_allow) if name not in set(ids)), None):
            raise ValueError(f"{source}: reviewed.allow names {bad!r}, which is not a rule of this profile")
        # The finish words some rule of the profile names: only such a finish can take the place of a wall.
        self.finish_words = frozenset(
            word
            for rules in (self.city_rules, *self.area_rules.values(), kept)
            for rule in rules
            for op, key, words in rule.conditions
            if op == "in" and key == "finish"
            for word in words
        )
        self.needs_forms = any(
            c[1] in {"form", "depth_m", "length_m", "attached"}
            for rules in (self.city_rules, *self.area_rules.values(), self.builtin)
            for r in rules
            for c in r.conditions
        )

    def _with_fallback(self, builtin, source):
        """The built-in rules with the city's own ordinary building (`defaults.family` or `defaults.variant`) as the
        rule that decides when nothing else does. It keeps the place and the `review` mark of the built-in fallback and
        is named after what it decides, so that a scene never says brick of a building the city calls timber."""
        named = self.defaults.variant or self.defaults.family
        if not named:
            return builtin
        if self.defaults.variant and self.defaults.variant not in self.variants:
            raise ValueError(f"{source} defaults: unknown variant {self.defaults.variant!r}")
        index = next((i for i, rule in enumerate(builtin) if not rule.conditions), None)
        if index is None:
            raise ValueError(f"{source} defaults: family and variant change the built-in fallback, and builtin_rules is false")
        old = builtin[index]
        replaced = old._replace(
            id=f"fallback-{named}", family=None if self.defaults.variant else self.defaults.family, variant=self.defaults.variant
        )
        return (*builtin[:index], replaced, *builtin[index + 1 :])

    @staticmethod
    def _reviewed(block, source, known):
        """The `reviewed` block: contexts a city has checked by hand, closed to every rule that does not name them."""
        if block is None:
            return frozenset(), frozenset(), None
        where = f"{source} reviewed"
        if not isinstance(block, dict) or (bad := set(block) - REVIEWED_KEYS):
            raise ValueError(
                f"{where}: expected an object with {', '.join(sorted(REVIEWED_KEYS))}"
                + (f", not {sorted(bad)[0]!r}" if isinstance(block, dict) else "")
            )
        for key in ("contexts", "allow"):
            names = block.get(key, [])
            if not isinstance(names, list) or not all(isinstance(n, str) and n for n in names):
                raise ValueError(f"{where}: {key} must be a list of names")
        if not block.get("contexts"):
            raise ValueError(f"{where}: contexts must list at least one context")
        _text(block.get("note"), where, "note")
        if bad := next((c for c in block["contexts"] if c not in known), None):
            raise ValueError(f"{where}: context {bad!r} is never assigned by a zone or a default")
        return frozenset(block["contexts"]), frozenset(block.get("allow", [])), block.get("note")

    @staticmethod
    def _eras(eras, source):
        if not isinstance(eras, list):
            raise ValueError(f"{source}: eras must be a list")
        seen = set()
        for era in eras:
            if (
                not isinstance(era, dict)
                or not isinstance(era.get("id"), str)
                or set(era) - {"id", "from", "to"}
            ):
                raise ValueError(f"{source}: an era needs an id and optional from and to years")
            if era["id"] in seen:
                raise ValueError(f"{source}: era {era['id']!r} is defined twice")
            seen.add(era["id"])
            for bound in ("from", "to"):
                if era.get(bound) is not None and not (
                    isinstance(era[bound], int) and not isinstance(era[bound], bool)
                ):
                    raise ValueError(f"{source}: era {era['id']!r} {bound} must be a year")
            if era.get("from") is not None and era.get("to") is not None and era["from"] > era["to"]:
                raise ValueError(f"{source}: era {era['id']!r} ends before it starts")
        return eras

    @staticmethod
    def _variants(variants, source):
        if not isinstance(variants, dict):
            raise ValueError(f"{source}: variants must be an object")
        for key, variant in variants.items():
            where = f"{source} variant {key!r}"
            if not isinstance(variant, dict) or set(variant) - VARIANT_KEYS:
                raise ValueError(f"{where}: expected an object with {', '.join(sorted(VARIANT_KEYS))}")
            if variant.get("family") not in FAMILIES:
                raise ValueError(f"{where}: unknown family {variant.get('family')!r}")
            if "roof" in variant:
                _roof(variant["roof"], where)
            palette = variant.get("palette", [])
            if not isinstance(palette, list) or not all(
                isinstance(c, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", c) for c in palette
            ):
                raise ValueError(f"{where}: palette must be a list of #rrggbb colours")
        return variants

    def era_of(self, year):
        if year is None:
            return None
        for era in self.eras:
            if (era.get("from") is None or year >= era["from"]) and (
                era.get("to") is None or year <= era["to"]
            ):
                return era["id"]
        return None

    def context_of(self, area, x, y):
        entry = self.areas.get(area)
        for zone in (*(entry["zones"] if entry else ()), *self.zones):
            if zone.covers(x, y):
                return zone.context
        return (entry and entry["default"]) or self.default_context

    def known_context(self, area, x, y):
        """The context a zone, an area default or a written `default_context` gives a point, else None: the profile
        says nothing about it (context_of would answer with the implied default `mixed`)."""
        entry = self.areas.get(area)
        for zone in (*(entry["zones"] if entry else ()), *self.zones):
            if zone.covers(x, y):
                return zone.context
        return (entry and entry["default"]) or (self.default_context if self.explicit_default else None)

    @staticmethod
    def _disabled(names, where, builtin):
        if not isinstance(names, list) or not all(isinstance(n, str) for n in names):
            raise ValueError(f"{where}: disable_rules must be a list of built-in rule ids")
        known = {r.id for r in builtin}
        if bad := next((n for n in names if n not in known), None):
            listing = ", ".join(sorted(known)) or "none: the built-in rules are dropped"
            raise ValueError(
                f"{where}: disable_rules names {bad!r}, which is not a built-in rule. Known: {listing}"
            )
        return frozenset(names)

    def rules_for(self, area):
        """The rules in the order they are tried: those without `after` first (area, then city), then the built-in
        rules less the disabled ones, each followed by the rules placed `after` it (area, then city). A disabled rule
        keeps its place for `after`."""
        if area not in self._chains:
            own = (*self.area_rules.get(area, ()), *self.city_rules)
            skipped = self.disabled | self.areas.get(area, {}).get("disabled", frozenset())
            chain = [r for r in own if not r.after]
            for builtin in self.builtin:
                if builtin.id not in skipped:
                    chain.append(builtin)
                chain.extend(r for r in own if r.after == builtin.id)
            self._chains[area] = tuple(chain)
        return self._chains[area]

    def facts(self, context, props, form=None, supplied=None, use_property=None):
        """The facts a rule reads. `supplied` are the facts from a facts file that stand for this building (see
        building_facts.resolve); they replace the mapped wall, floors and year and add finish and renovated.
        `finish_differs` and `floors_conflict` are derived: see the building guide."""
        supplied = supplied or {}

        def value(field, mapped):
            return supplied[field]["value"] if field in supplied else mapped

        year = value("year_built", props.get("year_built"))
        year = year if isinstance(year, int) and not isinstance(year, bool) else None
        wall = value("wall", (props.get("finish") or {}).get("wall_material"))
        finish = value("finish", None)
        facts = dict(
            kind=props.get("building_type"),
            use=use_of(props, use_property),
            context=context,
            wall=wall,
            height_m=props.get("height_m"),
            height_status=props.get("height_status"),
            area_m2=props.get("footprint_area_m2"),
            floors=value("floors", props.get("floors")),
            year=year,
            era=self.era_of(year),
            finish=finish,
            renovated=value("renovated", None),
            # A supplied finish that a rule of the profile takes and that names another exterior than the wall: the
            # wall is then the structure behind it. A finish no rule takes does not displace the wall.
            finish_differs=finish is not None and wall is not None and finish != wall and finish in self.finish_words,
            # The supplied storeys disagree with the scene's own (see building_facts.Facts.match).
            floors_conflict=bool(supplied.get("floors", {}).get("conflict")),
        )
        if form:
            facts.update(
                form=form["form"],
                depth_m=form.get("depth_m"),
                length_m=form.get("length_m"),
                attached=form.get("attached"),
            )
        return facts

    def _reviewed_rule(self, area, context, facts, identifier):
        """The first rule that holds and may decide in a reviewed context: one whose `when` names a context (and so
        holds only where the building's context is one of them) or one listed under `reviewed.allow`. A rule that
        holds but may not decide is counted in `skipped`, as if it had not matched."""
        for rule in self.rules_for(area):
            if not _holds(rule.conditions, facts):
                continue
            if rule.id in self.reviewed_allow or any(op == "in" and key == "context" for op, key, _ in rule.conditions):
                return rule
            self.skipped[rule.id] += 1
        subject = f" for {identifier}" if identifier else ""
        raise ValueError(
            f"{self.source}: no rule may decide in the reviewed context {context!r}{subject}. "
            f"Add a rule whose when names the context, or list a rule under reviewed.allow"
        )

    def _family_roof(self, family, height, context):
        """The roof of a family when nothing maps one and no rule or variant names one: the city's own choice
        (`defaults.roof`), else the built-in table. A brick or plaster building is flat from a height and in some
        contexts (`defaults.flat_roof_from_m` and `flat_roof_contexts`, 21 m and the estate, market and office)."""
        roof = self.defaults.roof_of(family)
        return "flat" if self.defaults.flat_roof(family, height, context) else roof


    def decide(self, area, context, props, form=None, identifier=None, supplied=None, use_property=None):
        """The fabric record of a building. `supplied` are the facts a facts file gave it, merged by
        building_facts.Facts.match (a mapped fact still wins over a weaker supplied one). The evidence of the deciding
        rule is the weakest of its own and that of the supplied facts its conditions read."""
        winners = resolve(props, supplied) if supplied else {}
        facts = self.facts(context, props, form, winners, use_property)
        if context in self.reviewed_contexts:
            rule = self._reviewed_rule(area, context, facts, identifier)
        else:
            rule = next((r for r in self.rules_for(area) if _holds(r.conditions, facts)), None)
        if rule is None:
            raise ValueError(f"{self.source}: no fabric rule matches a building in context {context!r}")
        evidence = rule.evidence
        if winners:
            used = used_facts(winners, {condition[1] for condition in rule.conditions})
            evidence = weakest(evidence, *(winners[field]["status"] for field in used))
        variant = self.variants[rule.variant] if rule.variant else None
        family = variant["family"] if variant else rule.family
        height = props.get("height_m") or 0
        if rule.roof == KEEP:
            # The rule changes the family and not the roof: the roof is what the fallback would have given.
            held = self.variants[self.defaults.variant] if self.defaults.variant else None
            roof = props.get("roof_shape") or (held or {}).get("roof")
            roof = roof or self._family_roof((held or {}).get("family") or self.defaults.family or "brick", height, context)
        else:
            roof = props.get("roof_shape") or rule.roof or (variant or {}).get("roof")
            roof = roof or self._family_roof(family, height, context)
        fabric = dict(family=family, context=context, roof=roof, rule=rule.id, evidence=evidence)
        if self.defaults.declared:
            # Only what the city declared is written, so a scene built without defaults is what it always was.
            if not self.defaults.chimneys:
                fabric["chimney"] = False
            if finish := self.defaults.roof_finishes.get(family):
                fabric["roof_finish"] = finish
            if self.defaults.storey_declared:
                fabric["storey_m"] = self.defaults.storey_height_m
        if winners and getattr(supplied, "traced", False) and (basis := _basis(rule, winners, facts["wall"])):
            fabric["basis"] = basis
        use, use_basis = use_with_basis(props, use_property)
        if use_basis == "supplied":
            # Only what the finished scene cannot give back: the mapped use is recomputed from the map.
            fabric["use"] = dict(value=use, basis=use_basis)
        if rule.review:
            fabric["review"] = True
        if form:
            fabric["form"] = form["form"]
        if variant:
            fabric["variant"] = rule.variant
            if variant.get("label"):
                fabric["label"] = variant["label"]
            if variant.get("palette") and identifier is not None:
                from .city_classify import seed_for

                fabric["wall_color"] = variant["palette"][
                    seed_for(identifier) % len(variant["palette"])
                ].lower()
        if winners:
            fabric["facts"] = {field: dict(entry) for field, entry in winners.items()}
            if "finish" in winners and winners["finish"]["value"] not in self.finish_words:
                # A vocabulary gap the city can see: no rule of the profile takes this finish word.
                fabric["facts"]["finish"]["unread"] = True
        return fabric


def load_profile(document=None, source="fabric profile", contexts=()):
    return Profile(document, source, contexts)


def load_fabric_profile(context, contexts=()):
    """The area or city profile named by building_fabric_file, else the built-in rules alone."""
    path = context.config.get("building_fabric_file")
    if not path:
        return Profile(None, "built-in rules", contexts)
    return Profile(json.loads(context.reference(path).read_text()), str(path), contexts)


def family_for(context, kind, height, area):
    return Profile().decide(None, context, dict(building_type=kind, height_m=height, footprint_area_m2=area))[
        "family"
    ]


def fabric_decision(district, props, form=None, profile=None, identifier=None, area=None, supplied=None):
    """Family and roof of an ordinary building in a district context (also used by the city massing level)."""
    return (profile or Profile()).decide(area, district, props, form, identifier, supplied)


def validate_roof_plan(feature, plan, latitude):
    scale_x = metres_per_degree_lon(latitude)

    def metres(geometry):
        return affinity.scale(geometry, xfact=scale_x, yfact=METRES_PER_DEGREE_LAT, origin=(0, 0))

    footprint = metres(shape(feature["geometry"]))
    for run in plan["runs"]:
        axis = metres(LineString(run["axis"]))
        width, rise = run["width_m"], run["rise_m"]
        if (
            run["kind"] not in {"hip", "vault", "vents", "panels", "rooflights", "raised", "stacks"}
            or len(run["axis"]) != 2
            or axis.length < 0.1
            or width <= 0
            or rise <= 0
            or not footprint.covers(axis.buffer(width / 2, cap_style="flat"))
        ):
            raise ValueError(f"Invalid roof installation on {feature['id']}")


def _latitude(context, features=()):
    """The latitude forms and roof plans are measured at: the middle of the context's bbox. A minimal host context
    with no bbox falls back to the middle of the features' own extent (0 for no features, which only a test has)."""
    try:
        bbox = context.bbox
    except (AttributeError, KeyError):
        bbox = None
    if bbox:
        return (bbox[1] + bbox[3]) / 2
    bounds = [shape(feature["geometry"]).bounds for feature in features]
    return (min(b[1] for b in bounds) + max(b[3] for b in bounds)) / 2 if bounds else 0.0


def _decide(profile, area, feature, forms, supplied=None):
    point = shape(feature["geometry"]).representative_point()
    district = profile.context_of(area, point.x, point.y)
    return profile.decide(
        area, district, feature["properties"], forms.get(feature["id"]), feature["id"], (supplied or {}).get(feature["id"])
    )


def _bbox(context):
    try:
        return context.bbox
    except (AttributeError, KeyError):
        return None


def fabric_preview(context, buildings=None):
    """The fabric the fabric stage will assign a footprint (district zones and fabric rules; roof plans aside), for a
    stage that runs before it and must match the game's facade (the business signs' wall strips). Pass the scene's
    buildings so the forms of their neighbours are known, as they are in the fabric stage."""
    profile, area = load_fabric_profile(context), context.config["id"]
    forms = (
        classify_forms(buildings["features"], _latitude(context, buildings["features"]), profile.thresholds)
        if buildings
        else {}
    )
    supplied = {}
    if buildings and (facts := load_for(context)):
        supplied, _ = facts.match(buildings["features"], _bbox(context))
    return lambda feature: _decide(profile, area, feature, forms, supplied)


def fabric_metrics(features):
    """Counts of the families, deciding rules and evidence of the buildings that have a fabric record, and (only
    when a facts file supplied any) the buildings per supplied fact and status and per `basis` of an exterior fact."""
    fabrics = [f["properties"]["fabric"] for f in features if f["properties"].get("fabric")]
    counts = dict(
        fabric_families=dict(Counter(f["family"] for f in fabrics)),
        fabric_rules=dict(sorted(Counter(f["rule"] for f in fabrics if f.get("rule")).items())),
        fabric_evidence=dict(sorted(Counter(f["evidence"] for f in fabrics if f.get("evidence")).items())),
    )
    if supplied := facts_metrics(features):
        counts["fabric_facts"] = supplied
    if basis := Counter(f["basis"] for f in fabrics if f.get("basis")):
        counts["fabric_basis"] = dict(sorted(basis.items()))
    if unread := Counter(
        f["facts"]["finish"]["value"] for f in fabrics if (f.get("facts") or {}).get("finish", {}).get("unread")
    ):
        counts["fabric_unread_finish"] = dict(sorted(unread.items()))
    return counts


def assign_fabric(context, buildings, architecture, facts_report=None, reviewed_skips=None):
    """Decide the fabric of every ordinary building. With a `building_facts_file`, the facts it supplies are read by
    the rules and kept in `fabric.facts`. `facts_report`, when given, receives the match counts of the records and
    `reviewed_skips` the decisions the profile's reviewed contexts refused each rule (see Profile)."""
    profile, area = load_fabric_profile(context), context.config["id"]
    facts = load_for(context)
    supplied = {}
    if facts:
        supplied, report = facts.match(buildings["features"], _bbox(context))
        if facts_report is not None:
            facts_report.update(report, own_architecture=0, credits=[])
    reviewed = {model["target"] for model in architecture}
    plans = {}
    if catalog := context.config.get("roof_plans_file"):
        document = json.loads(context.reference(catalog).read_text())
        plans = dict(document["buildings"])
    latitude = _latitude(context, buildings["features"])
    forms = classify_forms(buildings["features"], latitude, profile.thresholds)
    counts = Counter()
    for feature in buildings["features"]:
        if plan := plans.pop(feature["id"], None):
            validate_roof_plan(feature, plan, latitude)
            feature["properties"]["roof_plan"] = dict(plan, source=document["source"])
        if feature["id"] in reviewed:
            if facts_report is not None and feature["id"] in supplied:
                facts_report["own_architecture"] += 1
            continue
        fabric = _decide(profile, area, feature, forms, supplied)
        feature["properties"]["fabric"] = fabric
        if fabric.get("facts"):
            record_year(feature["properties"], fabric["facts"], facts.sources)
        counts[fabric["family"]] += 1
    if plans:
        raise ValueError(f"Unmatched roof plans: {sorted(plans)}")
    if reviewed_skips is not None:
        reviewed_skips.update(profile.skipped)
    if facts_report is not None and facts:
        used = {
            entry["source"]
            for feature in buildings["features"]
            for entry in (feature["properties"].get("fabric") or {}).get("facts", {}).values()
            if entry.get("source")
        }
        facts_report["credits"] = facts.credits(used)
    return dict(counts)
