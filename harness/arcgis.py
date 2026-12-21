# SPDX-License-Identifier: GPL-3.0-or-later
"""Bounded ArcGIS feature queries, verified against an independent object ID listing."""

import json
from hashlib import sha256
from urllib.parse import urlencode


def read_json(context, key, url):
    data = json.loads(context.fetch(key, url).read_text())
    if "error" in data:
        raise ValueError(f"{key}: {data['error']}")
    return data


def envelope(bbox):
    return dict(
        geometry=",".join(map(str, bbox)),
        geometryType="esriGeometryEnvelope",
        inSR=4326,
        spatialRel="esriSpatialRelIntersects",
    )


def sheet_ids(context, key, endpoint, field):
    query = urlencode(dict(**envelope(context.bbox), outFields=field, returnGeometry="false", f="json"))
    response = read_json(context, key, f"{endpoint}?{query}")
    tiles = {feature["attributes"][field] for feature in response.get("features", [])}
    if not tiles or response.get("exceededTransferLimit"):
        raise ValueError(f"Incomplete sheet coverage for {context.bbox}")
    return sorted(tiles)


def coded_domains(metadata):
    return {
        f["name"]: {v["code"]: v["name"] for v in f["domain"]["codedValues"]}
        for f in metadata["fields"]
        if (f.get("domain") or {}).get("type") == "codedValue"
    }


def feature_pages(
    context,
    prefix,
    layer,
    fields,
    *,
    page_size,
    object_id="OBJECTID",
    out_format="json",
    out_sr=4326,
    precision=None,
    by_id=False,
    hashed=False,
):
    """Read pages by ID or by ordered offset. Never return a partial or reordered inventory.

    Hash the full query when multiple output projections or field sets can share one prefix.
    For fixed queries, the caller must supply a unique prefix for the layer, extent and fields.
    """

    def query(suffix, params):
        url = f"{layer}/query?{urlencode(params)}"
        key = f"{prefix}-{suffix}"
        if hashed:
            key += "-" + sha256(url.encode("ascii")).hexdigest()[:16]
        return read_json(context, key + (".geojson" if by_id and params["f"] == "geojson" else ".json"), url)

    bounds = envelope(context.bbox)
    # Request receipts include the exact URL, including parameter order.
    if by_id:
        bounds = {k: bounds[k] for k in ("geometry", "inSR", "geometryType", "spatialRel")}
    if hashed:
        bounds = {"where": "1=1", **bounds}
    selection = dict(f="json", returnIdsOnly="true") if hashed else dict(returnIdsOnly="true", f="json")
    listing = query("ids", {**bounds, **selection})
    ids = sorted(set(listing["objectIds"] or []))
    if listing.get("exceededTransferLimit"):
        raise ValueError(f"Incomplete object ID listing for {prefix}")
    key = "attributes" if out_format == "json" else "properties"
    for start in range(0, len(ids), page_size):
        batch = ids[start : start + page_size]
        if by_id:
            params = dict(
                objectIds=",".join(map(str, batch)), outFields=fields, returnGeometry="true", outSR=out_sr
            )
            if precision is not None:
                params["geometryPrecision"] = precision
            params["f"] = out_format
        elif hashed:
            params = dict(
                **bounds,
                f=out_format,
                outSR=out_sr,
                outFields=fields,
                returnGeometry="true",
                returnZ="false",
                returnM="false",
                orderByFields=object_id,
                resultOffset=start,
                resultRecordCount=page_size,
            )
        else:
            params = dict(
                **bounds,
                outFields=fields,
                returnGeometry="true",
                outSR=out_sr,
                orderByFields=object_id + " ASC",
                resultOffset=start,
                resultRecordCount=page_size,
                f=out_format,
            )
        page = query(str(start) if by_id else f"page-{start}", params)
        rows = sorted(page["features"], key=lambda row: row[key][object_id])
        if [row[key][object_id] for row in rows] != batch:
            raise ValueError(f"Incomplete {prefix} geometry page {start}. Use a fresh cache.")
        yield from rows
