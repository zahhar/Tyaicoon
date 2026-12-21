# SPDX-License-Identifier: GPL-3.0-or-later
"""Bind reusable education exteriors to supported footprints and keep source geometry intact."""

import json
import math
from collections import defaultdict

from shapely import STRtree
from shapely.geometry import box, shape

from .building_fabric import fabric_metrics
from .context import digest
from .geo import METRES_PER_DEGREE_LAT, METRES_PER_DEGREE_LON_EQUATOR

OSM = "https://www.openstreetmap.org/"
DROPPED = {"review", "variant", "label", "wall_color", "basis", "roof_finish", "chimney", "storey_m"}  # decided by a fabric rule or the city defaults the education model replaces


class EducationCatalog:
    def __init__(self, path):
        self.profile = json.loads(path.read_text())
        inventory = path.parent / self.profile["inventory"]
        data = json.loads(inventory.read_text())
        self.snapshot = data["osm_snapshot"]
        self.checksum = digest(inventory)
        self.rows = data["buildings"]
        self.polygons = [shape(row["geometry"]) for row in self.rows]
        self.index = STRtree(self.polygons)

    def family(self, row):
        lon, lat = row["origin"]
        for zone in self.profile.get("zones", []):
            w, s, e, n = zone["bbox"]
            if row["kind"] == zone["kind"] and w <= lon <= e and s <= lat <= n:
                return zone["family"]
        return row["kind"]

    def apply(self, props, row, reviewed=False):
        family = self.family(row)
        style = self.profile["families"][family]
        props["education"] = dict(
            kind=row["kind"],
            name=row["name"],
            match=row["match"],
            footprint=OSM + row["osm"],
            sites=row["sites"],
            reference=style["reference"],
        )
        if reviewed:
            return
        if not props.get("name"):
            props["name"] = row["name"]
        if props.get("height_status") == "Synthetic":
            if row["height_m"] or row["floors"]:
                props.update(
                    height_m=row["height_m"] or row["floors"] * 3.2,
                    height_status="Estimated",
                    height_method="Mapped height"
                    if row["height_m"]
                    else "Mapped storeys multiplied by 3.2 m",
                    height_source=OSM + row["osm"],
                )
            else:
                props.update(
                    height_m=style["height_m"],
                    height_method="Education building family estimate",
                    height_source="City education profile",
                )
        if row["floors"] and not props.get("floors"):
            props.update(floors=row["floors"], floors_source=OSM + row["osm"])
        if row["roof"] and not props.get("roof_shape"):
            props.update(roof_shape=row["roof"], roof_source=OSM + row["osm"])
        if row["finish"] and not props.get("finish"):
            props["finish"] = dict(row["finish"], source=OSM + row["osm"])
        fabric = {k: v for k, v in props.get("fabric", {}).items() if k not in DROPPED}
        props["fabric"] = dict(
            fabric, family=family, roof=props.get("roof_shape") or style["roof"], rule="education", evidence="Derived"
        )

    def district(self, scene, architecture, former_sites=()):
        features = scene["buildings"]["features"]
        reviewed = {model["target"] for model in architecture}
        indices = sorted(self.index.query(box(*scene["bbox"]), predicate="intersects"))
        if not indices:
            return
        outlines = [shape(f["geometry"]) for f in features]
        index = STRtree(outlines)
        by_url = defaultdict(set)
        for n, feature in enumerate(features):
            for key in ("osm_attribute_reference", "footprint_source"):
                if url := feature["properties"].get(key):
                    by_url[url].add(n)
        proposals = {}
        for i in indices:
            row, poly = self.rows[i], self.polygons[i]
            if row["osm"] in former_sites:
                continue
            direct = by_url.get(OSM + row["osm"])
            if direct:
                if len(direct) != 1:
                    continue
                (n,) = direct
            else:
                # Match unlabelled cadastral outlines only on strong, unique overlap.
                hits = []
                for j in index.query(poly, predicate="intersects"):
                    intersection = poly.intersection(outlines[j]).area
                    if intersection / (poly.area + outlines[j].area - intersection) >= 0.75:
                        hits.append(j)
                if len(hits) != 1:
                    continue
                n = hits[0]
            proposals.setdefault(n, []).append(i)
        views, matched = {}, []
        for n, hits in proposals.items():
            if len(hits) != 1:
                continue
            i = hits[0]
            feat, row = features[n], self.rows[i]
            props = feat["properties"]
            custom = feat["id"] in reviewed
            self.apply(props, row, custom)
            matched.append(row["osm"])
            x, y = row["origin"]
            w, s, e, north = scene["bbox"]
            if custom or not (w <= x <= e and s <= y <= north):
                continue
            family = props["fabric"]["family"]
            bounds = outlines[n].bounds
            extent = max(
                (bounds[2] - bounds[0]) * METRES_PER_DEGREE_LON_EQUATOR * math.cos(math.radians(y)), (bounds[3] - bounds[1]) * METRES_PER_DEGREE_LAT
            )
            d = max(33, extent * 0.87)
            view = dict(
                id="education-" + row["osm"].replace("/", "-"),
                name=row["name"] or family.capitalize(),
                lon=x,
                lat=y,
                camera=dict(
                    offset=[round(d * 0.62, 1), round(d * 0.59, 1), round(d * 0.92, 1)],
                    target_height_m=round(props["height_m"] * 0.48, 1),
                ),
            )
            # One named representative per family keeps the district survey compact.
            rank = (bool(row["name"]), row["match"] == "building-tag", -abs(extent - 60), row["osm"])
            if family not in views or rank > views[family][0]:
                views[family] = (rank, view)
        scene["education_views"] = [v for _, v in views.values()]
        scene["metrics"]["education"] = dict(
            candidates=len(indices),
            matched=sorted(matched),
            inventory_sha256=self.checksum,
            osm_snapshot=self.snapshot,
        )
        scene["metrics"]["buildings"].update(fabric_metrics(features))

    def base(self, manifest):
        extent = box(*manifest["bbox"])
        districts = [box(*d["bbox"]) for d in manifest.get("details", [])] or [extent]
        result = []
        for row, polygon in zip(self.rows, self.polygons):
            if not extent.intersects(polygon) or any(b.intersects(polygon) for b in districts):
                continue
            props = dict(height_status="Synthetic")
            self.apply(props, row)
            result.append(
                dict(
                    type="Feature",
                    id="building-osm-" + row["osm"].replace("/", "-"),
                    origin=row["origin"],
                    geometry=row["geometry"],
                    properties=props,
                )
            )
        return result


def duplicate_shells(features, protected):
    """Overlapping districts may bind a cadastral ID and an OSM ID to the same teaching footprint."""
    groups = defaultdict(list)
    for _, feature in features:
        if record := feature["properties"].get("education"):
            groups[record["footprint"]].append(feature["id"])
    hidden = set()
    for ids in groups.values():
        keep = protected.intersection(ids) or {ids[0]}
        hidden.update(key for key in ids if key not in keep)
    return hidden


def compile_education(context, scene, architecture, inherited=None):
    path = context.config.get("education_file") or inherited
    if not path and (fabric := context.config.get("building_fabric_file")):
        fabric_path = context.reference(fabric)
        if ref := json.loads(fabric_path.read_text()).get("education_file"):
            path = fabric_path.parent / ref
    if path:
        EducationCatalog(context.reference(path)).district(
            scene, architecture, context.config.get("former_education_sites", {})
        )
