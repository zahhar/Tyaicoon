# SPDX-License-Identifier: GPL-3.0-or-later
"""Decide again the facade family of ordinary buildings in a joined atlas, with the city's current fabric rules.

The district build writes `properties.fabric` from the rules in `building_fabric_file`. When the rules change, this
pass reruns the same engine over the atlas's detailed districts, with the same facts and footprint forms, so a
city can adopt a new archetype or a corrected rule without rebuilding a district. It reads the building's own
properties only; what the build stage left out (a footprint area, a height) is still missing here, and the
evidence counts it.

A joined atlas carries contexts that the district builds' own reviewed profiles gave (`estate`, `market`, `timber`
...). By default the pass keeps a building's context unless it is missing or equals the profile's default, and keeps
every notable building (the heritage-gaps check's predicate) as it is; settings keys restore the full re-decision.
"""

import json
from collections import Counter

from shapely.geometry import shape

from .building_fabric import Profile, _dig, fabric_metrics
from .building_facts import Facts, record_year
from .building_form import classify_forms
from .fabric_changes import substance
from .heritage_gaps import notable_ids

EDUCATION = {"kindergarten", "school", "university", "academic-court"}
# The keys the engine writes. Any other key of an existing record (a host's own note) is kept.
MANAGED = (
    "family",
    "context",
    "roof",
    "rule",
    "evidence",
    "review",
    "form",
    "variant",
    "label",
    "wall_color",
    "roof_finish",
    "chimney",
    "storey_m",
    "basis",
    "use",
    "facts",
)


def load(path):
    document = json.loads(path.read_text(encoding="utf-8"))
    return Profile(document, path.name)


def load_facts(path):
    return Facts(json.loads(path.read_text(encoding="utf-8")), path.name)


def load_notable(facts_dir):
    """The ids of the buildings the notable-building check counts: a Wikidata item, a heritage register code, an
    architect or a style in the city facts bundle (a directory of facts-*.json)."""
    return notable_ids(facts_dir)


def _brief(fabric):
    return dict(family=fabric.get("family"), rule=fabric.get("rule"), evidence=fabric.get("evidence"))


def _pinned(feature, models, notable=()):
    """Why the build's decision stays: an architecture model replaced it, an education family was set by the
    education inventory, a reviewed roof plan came with it, or the notable-building check counts it. None for an
    ordinary building."""
    props = feature["properties"]
    fabric = props["fabric"]
    if feature["id"] in models:
        return "model"
    if fabric.get("rule") == "education" or fabric.get("family") in EDUCATION:
        return "education"
    if props.get("roof_plan"):
        return "roof_plan"
    if feature["id"] in notable:
        return "notable"
    return None


def apply(
    scene, path, window=None, facts=None, derive_context=False, notable=(), trace=None, reference=None, use_property=None
):
    """Rewrite `fabric` of every ordinary building of one district scene; returns the log kept in evidence.json.

    `window` is the district id, the `areas` key of the profile. The context comes from the profile's zones for the
    district and the city, then an area default or a written `default_context`; a building the profile says nothing
    about keeps the context it has. A mapped roof shape wins as in the build. Buildings without a `fabric` record
    are not owned here.

    A context the building already has, other than the profile's default context, is kept (an earlier, reviewed
    decision such as a per-area profile's `estate`); the zones and the default decide only where it is missing or
    equals the default. `derive_context` decides every building from the profile again. `notable` is a set of building
    ids (see `load_notable`) whose fabric stays as it is, like a model; an empty set protects none.

    `facts` is the city's building facts file (a path, or a Facts the caller loaded once for every district). Its
    records are matched to this district's footprints (points outside the district's bbox are not counted), merged and
    read by the rules as in the build, and `fabric.facts` and `year_built` are written again.

    The `use` a rule reads is the one the build read (see building_fabric.use_with_basis): a host's `use_hint`, else
    the `fabric.use` the build recorded, else the property named by `use_property` (a dotted path, for scenes built
    before the build recorded it), else the use of the map. The activity stage's own use is never read.

    `trace` (a fabric_changes.Changes) collects every change of family or context for the change table, and
    `reference` (a fabric_reference.Check) sees every building after the pass. Neither changes what the pass writes.
    A profile with reviewed contexts counts the decisions it refused a rule there under `reviewed_skipped`."""
    profile = load(path)
    features = scene["buildings"]["features"]
    if facts is not None and not isinstance(facts, Facts):
        facts = load_facts(facts)
    supplied, found = facts.match(features, scene["bbox"]) if facts else ({}, None)
    models = {model["target"] for model in scene.get("architecture", [])}
    latitude = (scene["bbox"][1] + scene["bbox"][3]) / 2
    forms = classify_forms(features, latitude, profile.thresholds)
    changed, kept, missing, context_kept = {}, Counter(), Counter(), 0
    context_reviewed, context_moves = 0, Counter()
    decided = 0
    provenance = 0
    unmapped = Counter()
    own = 0
    if trace is not None:
        trace.reviewed = trace.reviewed | profile.reviewed_contexts
    for feature in features:
        props = feature["properties"]
        if not props.get("fabric"):
            continue
        if reason := _pinned(feature, models, notable):
            kept[reason] += 1
            own += feature["id"] in supplied
            continue
        old = props["fabric"]
        point = shape(feature["geometry"]).representative_point()
        existing = old.get("context")
        if existing and existing != profile.default_context and not derive_context:
            context = existing
            context_kept += 1
            context_reviewed += 1
        else:
            context = profile.known_context(window, point.x, point.y)
            if context is None:
                context = existing or profile.default_context
                context_kept += 1
        for fact in ("building_type", "height_m", "footprint_area_m2"):
            if props.get(fact) is None:
                missing[fact] += 1
        if getattr(use_property, "values", None) is not None:
            raw = _dig(props, use_property.path)
            if isinstance(raw, str) and raw not in use_property.values:
                unmapped[raw] += 1
        new = profile.decide(
            window, context, props, forms.get(feature["id"]), feature["id"], supplied.get(feature["id"]), use_property
        )
        if new.get("facts"):
            record_year(props, new["facts"], facts.sources)
        merged = {k: v for k, v in old.items() if k not in MANAGED} | new
        decided += 1
        if trace is not None:
            trace.decide()
        if (context_before := old.get("context")) != new.get("context"):
            context_moves[f"{context_before}->{new.get('context')}"] += 1
        if merged != old:
            props["fabric"] = merged
            if substance(merged) == substance(old):
                # Only bookkeeping (a use record, a basis, a conflict note): written, counted apart, never gated.
                provenance += 1
                if trace is not None:
                    trace.add_provenance()
            else:
                changed[feature["id"]] = dict(before=_brief(old), after=_brief(new))
                if trace is not None:
                    trace.record(feature, point, old, merged, window)
    if reference is not None:
        for feature in features:
            reference.see(feature["id"], feature["properties"], feature["id"] in models)
    if trace is not None:
        trace.skipped.update(profile.skipped)
    if changed or provenance:
        stats = scene.get("metrics", {}).get("buildings")
        if isinstance(stats, dict):
            stats.update(fabric_metrics(features))
            if found:
                stats["fabric_fact_records"] = dict(found, own_architecture=own)
    return dict(
        rules=path.name,
        decided=decided,
        changed=changed,
        **({"provenance_added": provenance} if provenance else {}),
        **({"use_unmapped": dict(sorted(unmapped.items()))} if unmapped else {}),
        kept=dict(sorted(kept.items())),
        context_kept=context_kept,
        context_reviewed=context_reviewed,
        context_moves=dict(sorted(context_moves.items())),
        missing_facts=dict(sorted(missing.items())),
        **({"facts": dict(found, own_architecture=own)} if found else {}),
        **({"reviewed_skipped": dict(sorted(profile.skipped.items()))} if profile.skipped else {}),
    )
