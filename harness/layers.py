# SPDX-License-Identifier: GPL-3.0-or-later
"""Optional city layers attached to the local district build."""

import json


def trolley_wires(context, s, args):
    if context.config.get("trolley_wires") is None or not context.config.get("live_transit_inventory"):
        return
    from .trolley_wires import area_wires

    record, source = area_wires(context, s["geography"]["features"], args)
    s["_geo_metrics"]["trolleyWires"] = record
    s["_geo_metrics"]["sources"].append(source)


def transit_sweep(context, s, args):
    rules = context.config.get("transit_sweep")
    if rules is None or not (context.config.get("transit_match_city") or rules.get("matched_shapes")):
        return
    from .transit_sweep import area_sweep

    s["_geo_metrics"]["transitSweep"] = area_sweep(
        context, s["geography"]["features"], rules, s["buildings"]["features"], args
    )


def signal_supports(context, s, args):
    if not context.config.get("traffic_controls_file"):
        return
    spec = json.loads(context.reference(context.config["traffic_controls_file"]).read_text())
    if not spec.get("signal_supports"):
        return
    from shapely.geometry import box

    from .signal_supports import mount_signals, municipal_supports

    supports, arms, inventory = municipal_supports(context, box(*context.bbox).buffer(0.0007), spec)
    report = mount_signals(
        s["geography"]["features"],
        supports,
        arms,
        spec.get("signal_support_rules"),
        source=spec["signal_supports"],
    )
    s["_geo_metrics"]["signalSupports"] = dict(inventory=inventory, **report)
    if inventory.get("availability") == "available":
        s["_geo_metrics"]["sources"].append(
            dict(
                name="Municipal signal supports and arms",
                url=spec["signal_supports"],
                license=spec["signal_support_terms"],
                tier="local",
                release_review=True,
            )
        )


def lighting(context, s, args):
    config = context.config
    if config.get("street_lighting_file"):
        from .street_lighting import coverage, lighting_data

        lamps, gaps, refs, s["clock"] = lighting_data(context)
        from .lighting_footprints import resolve_building_mounts, resolve_near_bridge_mounts

        if margins := config.get("bridge_lighting_margins_m"):
            resolve_near_bridge_mounts(
                lamps, s["geography"]["features"], s.get("hydrography", {}).get("features", []), margins
            )
        resolve_building_mounts(lamps, s["buildings"]["features"])
        s["street_lighting"] = dict(type="FeatureCollection", version=1, features=lamps)
        s["metrics"]["street_lighting"] = coverage(lamps, gaps)
        known = set(s["_assembled_urls"])
        s["sources"].extend(ref for ref in refs if ref["url"] not in known)


def wire_spans(context, s, args):
    if context.config.get("trolley_wires") is None or "trolleyWires" not in s["metrics"]["geography"]:
        return
    from .trolley_wires import build_spans

    rules = dict(context.config.get("trolley_wires") or {})
    if rules.get("spans_file"):
        # The city's mounting distances (configs/<city>.json `trolley_wire_spans`), not the stage's defaults.
        city = json.loads(context.reference(rules["spans_file"]).read_text())
        rules |= {k: v for k, v in city.get("trolley_wire_spans", {}).items() if k != "note"}
    s["metrics"]["geography"]["trolleyWires"]["anchors"] = build_spans(
        s["geography"]["features"],
        (s.get("street_lighting") or {}).get("features", []),
        s["buildings"]["features"],
        context.bbox,
        rules,
    )


def advertising(context, s, args):
    if context.config.get("outdoor_advertising_file"):
        from .outdoor_advertising import (
            advertising_coverage,
            advertising_data,
            assign_shelter_creatives,
            creative_catalog,
        )

        catalog = creative_catalog(context)
        assign_shelter_creatives(s["geography"]["features"], catalog)
        ads, refs = advertising_data(
            context, s["geography"]["features"], s["buildings"]["features"], catalog=catalog
        )
        s["outdoor_advertising"] = ads
        s["metrics"]["outdoor_advertising"] = advertising_coverage(ads["features"])
        known = set(s["_assembled_urls"])
        s["sources"].extend(ref for ref in refs if ref["url"] not in known)


def signs(context, scene, models):
    config = context.config
    if signs := config.get("business_signs"):
        # A sample of business signs (harness/business_signs.py): named premises from the OSM extract, drawn with the
        # architecture parts the scene already has. Only an area that asks for it gets it.
        from .business_signs import compile_signs, read_premises

        inventory = json.loads(context.reference(signs["inventory"]).read_text())
        osm = context.fetch(inventory["sources"]["osm"]["key"], inventory["sources"]["osm"]["url"])
        profile_signs = json.loads(context.reference(signs["file"]).read_text())
        from .building_fabric import fabric_preview
        from .business_signs import read_way_names
        from .retail import retail_signs

        compile_signs(
            scene,
            read_premises(osm, scene["bbox"]),
            profile_signs,
            bool(signs.get("names")),
            models,
            inventory.get("osm_snapshot"),
            fabric_of=fabric_preview(context, scene["buildings"]),
            form=signs.get("form", "city"),
            streets=signs.get("streets"),
            tiers=tuple(signs.get("tiers", (1, 2))),
            way_names=read_way_names(osm, scene["bbox"]),
            tier2_style=signs.get("tier2_style", "fascia"),
            retail=retail_signs(json.loads(context.reference(signs["retail_file"]).read_text()))
            if signs.get("retail_file")
            else None,
            verified_only=bool(signs.get("verified_only")),
        )


def finish(context, scene, args):
    config = context.config
    scene["_assembled_urls"] = {s.get("url") for s in scene["sources"]}
    lighting(context, scene, args)
    wire_spans(context, scene, args)
    advertising(context, scene, args)
    scene.pop("_assembled_urls")
    if config.get("vehicle_fleet_file"):
        from .vehicle_fleet import compile_fleet

        scene["vehicleFleet"] = compile_fleet(context, scene["geography"])
    for key in ("road_views", "street_views", "water_views"):
        if key in config:
            scene[key] = config[key]
    if config.get("activity"):
        from .activity import compile_activity

        compile_activity(context, scene)


def airfield_lights(context, slots, args):
    """Runway, taxiway and approach lights and PAPI of an area with an `airfield` block (harness/airfield_lights.py)."""
    if not context.config.get("airfield"):
        return
    from .airfield_lights import blocked_areas, light_layer
    from .buildings import projection
    from .geography_osm import area_document

    metres, wgs84 = projection(context.bbox)
    layer = light_layer(
        context,
        area_document(context),
        metres,
        wgs84,
        blocked_areas(slots["buildings"], slots["geography"], metres),
    )
    if layer:
        slots["metrics"]["airfield_lights"] = layer.pop("summary")
        slots["airfield_lights"] = layer


def airfield_objects(context, slots, args):
    """Control tower, windsocks, jet bridges, floodlight masts, fence and ground vehicles of an area with an `airfield`
    block (harness/airfield_objects.py)."""
    if not context.config.get("airfield"):
        return
    from .airfield_objects import blocked_areas, object_layer
    from .buildings import projection
    from .geography_osm import area_document

    metres, wgs84 = projection(context.bbox)
    layer = object_layer(
        context,
        area_document(context),
        metres,
        wgs84,
        blocked_areas(slots["buildings"], slots["geography"], metres),
    )
    if layer:
        slots["metrics"]["airfield_objects"] = layer.pop("summary")
        slots["airfield_objects"] = layer


def airfield_network(context, slots, args):
    """Taxi graph, runway ends, stands, holding positions and runway exits of an area with an `airfield` block
    (harness/airfield_network.py): the `airfield_network` block of the scene, docs/SCENES.md."""
    if not context.config.get("airfield"):
        return
    from .airfield_network import network_layer
    from .geo import NorthFrame
    from .geography_osm import area_document

    west, south, east, north = context.bbox
    origin = [(west + east) / 2, (south + north) / 2]
    frame = NorthFrame(*origin)
    layer = network_layer(context, area_document(context), lambda lon, lat: frame.to((lon, lat)), origin)
    if layer:
        slots["metrics"]["airfield_network"] = layer.pop("summary")
        slots["airfield_network"] = layer


def fabric_reference_check(context, s, args):
    """The reviewed places (`fabric_reference_file`) against the finished fabric: after the education and activity
    stages, because the street check reads the address labels the activity stage writes and counts only buildings the
    rules decided. A mismatch stops the build (the engine's architecture stage does the same after its education and
    fountain builders). A district scene is a partial check, as in the engine: the file lists the whole city, so `min`
    and the entries of other districts are not checked here (`fabric_reference_scope: "city"` in the area configuration
    keeps the whole check, for an area that is the whole city). The refine pass and the review of the joined atlas are
    the whole check."""
    if reference := context.config.get("fabric_reference_file"):
        from . import fabric_reference

        scope = context.config.get("fabric_reference_scope", "district")
        if scope not in ("district", "city"):
            raise ValueError(f'fabric_reference_scope must be "district" or "city", not {scope!r}')
        partial = scope == "district"
        check = fabric_reference.Check(
            fabric_reference.load_file(context.reference(reference)), partial=partial
        )
        targets = {model["target"] for model in s.get("architecture", [])}
        for feature in s["buildings"]["features"]:
            check.see(feature["id"], feature["properties"], feature["id"] in targets)
        mismatches, unmatched = check.result()
        if mismatches:
            raise ValueError(
                f"{reference}: the built fabric differs from the reference places\n"
                + fabric_reference.render(
                    mismatches,
                    unmatched,
                    skipped=check.not_rule_decided(),
                    not_checked=check.min_not_checked(),
                    partial=partial,
                )
            )
        s["metrics"]["buildings"]["fabric_reference"] = dict(
            mismatches=0,
            unmatched=unmatched,
            not_rule_decided=check.not_rule_decided(),
            **({"partial": True} if partial else {}),
            **({"min_not_checked": dict(check.min_not_checked())} if check.min_not_checked() else {}),
        )


def fabric(context, s, args):
    from .building_fabric import assign_fabric, fabric_metrics

    # The engine matches the register records to these footprints, rejects those that do not describe them (docs/BUILD.md
    # "Checked records") and returns the whole report: counts, `rejected_by`, `rejected_records` and the rest all go into the scene.
    facts_report, reviewed_skips = {}, {}
    counts = assign_fabric(context, s["buildings"], s.get("architecture", []), facts_report, reviewed_skips)
    s["metrics"]["buildings"].update(fabric_metrics(s["buildings"]["features"]), fabric_families=counts)
    if reviewed_skips:  # the decisions the profile's reviewed contexts refused each rule (docs/BUILD.md)
        s["metrics"]["buildings"]["fabric_reviewed_skipped"] = dict(sorted(reviewed_skips.items()))
    if facts_report:
        known = {source["url"] for source in s["sources"]}
        s["sources"].extend(credit for credit in facts_report.pop("credits") if credit["url"] not in known)
        s["metrics"]["buildings"]["fabric_fact_records"] = facts_report


def architecture(context, scene, args, *, signs_first=False):
    from .architecture import compile_architecture
    from .streetscape import compile_streetscapes

    config = context.config
    models = compile_architecture(context, scene["buildings"], scene["geography"])
    if "monuments" in config:
        from .monuments import compile_monuments

        public_art, scene["monument_views"], scene["metrics"]["monuments"] = compile_monuments(
            config, scene["geography"], scene["buildings"]
        )
        models.extend(public_art)
    if signs_first:
        signs(context, scene, models)
    models.extend(compile_streetscapes(context, scene["buildings"]))
    if profile := config.get("fuel_stations_file") or getattr(args, "fuel_profile", None):
        from .fuel_stations import compile_stations, load_catalog

        compile_stations(scene, *load_catalog(context.reference(profile)), models)
    if not signs_first:
        signs(context, scene, models)
    if models:
        scene["architecture"] = models
        if len({model["target"] for model in models}) != len(models):
            raise ValueError("A feature can have only one architectural treatment.")
    return models
