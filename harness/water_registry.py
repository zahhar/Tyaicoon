# SPDX-License-Identifier: GPL-3.0-or-later
"""Conservatively match mapped water features to a register in a local metric frame."""

from shapely import STRtree
from shapely.geometry import shape


def match_water(
    rows,
    boundary,
    features,
    *,
    table,
    role,
    metric,
    name_field,
    id_field,
    category_field,
    buffer_m,
    overlap,
    reciprocal,
    classify=None,
):
    """Require a single candidate, compatible channel names and reciprocal coverage for surfaces."""
    entries = []
    for row in rows:
        g = shape(row["geometry"])
        if g.intersects(boundary):
            entries.append((metric(g.intersection(boundary)), row["properties"]))
    buffered = [g.buffer(buffer_m) for g, _ in entries]
    tree = STRtree(buffered)
    matched = set()
    for f in features:
        p = f["properties"]
        if p["role"] != role:
            continue
        g = metric(shape(f["geometry"]))
        measure = "length" if role == "channel" else "area"
        hits = []
        for index in tree.query(g):
            attrs = entries[index][1]
            name = attrs.get(name_field)
            if role == "channel" and name and p.get("name") and name.casefold() != p["name"].casefold():
                continue
            ratio = getattr(g.intersection(buffered[index]), measure) / max(0.001, getattr(g, measure))
            # Reciprocal area coverage also identifies abbreviated lake names.
            if (
                role == "surface"
                and entries[index][0].area
                > g.buffer(buffer_m).intersection(entries[index][0]).area / reciprocal
            ):
                continue
            if ratio >= overlap:
                hits.append(index)
        if len(hits) == 1:
            attrs = entries[hits[0]][1]
            p["registryId"] = attrs.get(id_field)
            p["registryName"] = attrs.get(name_field)
            p["registryCategory"] = attrs.get(category_field)
            p["registryLayer"] = table
            if classify:
                classify(p)
            p["name"] = p.get("name") or p["registryName"]
            matched.add(hits[0])
    return dict(inBounds=len(entries), matched=len(matched), unmatched=len(entries) - len(matched))
