# SPDX-License-Identifier: GPL-3.0-or-later
"""Derive building uses from registered purposes with a host-supplied code map.

Register adapters yield (point, reference, record) triples. The reference identifies the
observation for ambiguity reports. A record carries code, label, record, date and source.
A fabric hint can resolve competing purposes. Activity requires unanimous evidence and
never replaces mapped use.
"""

import functools
import json
from collections import Counter
from pathlib import Path

from shapely import STRtree
from shapely.geometry import shape


def purpose_map(mapping):
    return {code: use for use, codes in mapping.items() for code in codes}


def attach_registered_uses(features, mapping, records, owner):
    """Keep the original observations and fill unknown uses only if all records agree."""
    profiles = purpose_map(mapping)
    for point, reference, record in records:
        activity = owner(point, reference)
        if activity is not None:
            activity.setdefault("registeredPurposes", []).append(record)
    for feature in features:
        activity = feature["properties"]["activity"]
        records = activity.get("registeredPurposes")
        if not records:
            continue
        records.sort(key=lambda r: (r["code"], r["record"]))
        uses = {profiles.get(r["code"]) if r["label"] else None for r in records}
        if activity["use"] == "unknown" and len(uses) == 1 and None not in uses:
            activity.update(
                use=uses.pop(), useEvidence="Derived from registered purpose and unique footprint containment"
            )


# A purpose that only serves another building on the plot (garages, farm and other auxiliary buildings). It never
# changes what the footprint looks like when a main purpose is also registered.
ANCILLARY_USE = "service"


def registered_use(records, profiles):
    """The use a footprint's registered purposes give. Records of unknown or unmapped codes are ignored and ancillary
    records (garages, farm and other auxiliary buildings) give way to a main purpose. One remaining use is the use.
    Housing next to any other purpose is "mixed" (a shop or an office under flats). Several non-residential uses give
    the one registered most often, "mixed" on a tie. When every record maps to one use this is the use the activity
    stage derives, so the two agree; where the activity stage stays "unknown" (conflicting purposes) this decides.
    Returns (use, record) or None; the record is the first, in (code, record) order, that supports the use."""
    mapped = []
    for record in sorted(records, key=lambda r: (r["code"], r["record"])):
        use = profiles.get(record["code"]) if record["label"] else None
        if use:
            mapped.append((use, record))
    if main := [item for item in mapped if item[0] != ANCILLARY_USE]:
        mapped = main
    if not mapped:
        return None
    counts = Counter(use for use, _ in mapped)
    if len(counts) == 1:
        use = mapped[0][0]
    elif "residential" in counts:
        use = "mixed"
    else:
        (first, n), (_, m) = counts.most_common(2)
        use = first if n > m else "mixed"
    supporting = [record for candidate, record in mapped if candidate == use]
    return use, (supporting or [mapped[0][1]])[0]


def registered_use_by_feature(features, mapping, records):
    """Find a facade hint for each footprint from points that only it covers."""
    profiles = purpose_map(mapping)
    tree = STRtree([shape(f["geometry"]) for f in features])
    found = {}
    for point, _, record in records:
        hits = tree.query(point, predicate="covered_by")
        if len(hits) == 1:
            found.setdefault(features[int(hits[0])]["id"], []).append(record)
    result = {}
    for identifier, records in found.items():
        if decided := registered_use(records, profiles):
            use, record = decided
            result[identifier] = dict(
                use=use, code=record["code"], record=record["record"], source=record["source"]
            )
    return result


def registered_uses(profile):
    """{purpose code: use}: the `registered_uses` map of the activity file the fabric profile names, flattened."""
    profile = Path(profile)
    activity = json.loads(profile.read_text()).get("activity_file")
    if not activity:
        return {}
    mapping = json.loads((profile.parent / activity).read_text()).get("registered_uses", {})
    return purpose_map(mapping)


def use_hints(features, profiles):
    """{feature id: use_hint} of the buildings whose `activity.registeredPurposes` give a use."""
    hints = {}
    for feature in features:
        records = (feature["properties"].get("activity") or {}).get("registeredPurposes")
        if records and (decided := registered_use(records, profiles)):
            use, record = decided
            hints[feature["id"]] = dict(use=use, evidence="Derived", source=record["source"])
    return hints


def with_registered_use(apply):
    """`apply` (visible_fabric.apply) with the registered use of each building as `use_hint` while it runs."""

    @functools.wraps(apply)
    def wrapped(scene, path, *args, **kwargs):
        profiles = registered_uses(path)
        features = scene["buildings"]["features"]
        hints = use_hints(features, profiles) if profiles else {}
        added = []
        for feature in features:
            if feature["id"] in hints and "use_hint" not in feature["properties"]:
                feature["properties"]["use_hint"] = hints[feature["id"]]
                added.append(feature)
        try:
            return apply(scene, path, *args, **kwargs)
        finally:
            for feature in added:
                feature["properties"].pop("use_hint", None)

    wrapped.registered_use = True
    return wrapped


def install():
    """Wrap the engine's fabric pass once. Returns True when it was wrapped by this call."""
    from . import visible_fabric

    if getattr(visible_fabric.apply, "registered_use", False):
        return False
    visible_fabric.apply = with_registered_use(visible_fabric.apply)
    return True
