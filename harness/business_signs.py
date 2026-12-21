# SPDX-License-Identifier: GPL-3.0-or-later
"""Business signs, a sample (docs: side-session note businesses-signs-2026-12-12.md): a sign band on the street-facing
facade of each named premise, a shopfront only with ground-floor evidence, blade signs for a few kinds, hotel name
signs; drawn with the scene's existing architecture parts (box, fascia-letters), detail level only.

Evidence: kind, name, brand and level are Observed (OSM). The host building and facade are Derived (the premise point
inside a footprint, the footprint edge nearest the point and a street). The ground floor is Observed (level=0 or the
premise is the building), Derived (a point inside a footprint, no level) or Estimated (no footprint holds the point:
band only, no shopfront). Band height, size and blade signs are Estimated. Chain colours are Estimated from the brand's
public colours, not yet reviewed against an exterior; the kind palette is Synthetic.
"""

import json
import math
import re
import unicodedata

from shapely.geometry import LineString, Point, shape

from .architecture import Model
from .geo import NorthFrame


class Frame(NorthFrame):
    """The north-up frame of the signs, rounding to 7 places; kept importable for city code."""

    def __init__(self, lon, lat):
        super().__init__(lon, lat, digits=7)

AMENITY = {
    "cafe",
    "restaurant",
    "fast_food",
    "bar",
    "pub",
    "pharmacy",
    "bank",
    "bureau_de_change",
    "ice_cream",
    "post_office",
    "dentist",
    "clinic",
    "doctors",
    "veterinary",
    "nightclub",
    "cinema",
    "theatre",
    "food_court",
}
LODGING = {"hotel", "hostel", "guest_house", "motel", "apartment"}
BLADE = {
    "amenity:cafe",
    "amenity:bar",
    "amenity:pub",
    "amenity:pharmacy",
    "amenity:bank",
    "amenity:restaurant",
}
SHOPFRONT = (
    "shop:",
    "amenity:cafe",
    "amenity:restaurant",
    "amenity:fast_food",
    "amenity:bar",
    "amenity:pub",
    "amenity:pharmacy",
    "amenity:bank",
    "amenity:ice_cream",
    "amenity:bureau_de_change",
    "amenity:post_office",
)
BAND_Y, BAND_H, BAND_D = 3.45, 0.7, 0.14
# Tier 1, building signs (reviewer, 2026-12-12): the building's main occupant (the premise mapped as the building) or a
# large-format kind gets a name sign at the parapet of a free street-facing facade, letters 1.0-1.6 m by height.
# Tier 2, the ground floor: colour bands, chain stripes and blade signs, no letters.
# Fuel stations carry their own canopy and pylon signs (harness/fuel_stations.py); they are not premises here.
TIER1 = {
    "tourism:hotel",
    "shop:supermarket",
    "shop:mall",
    "shop:department_store",
    "amenity:cinema",
    "amenity:bank",
}
# Blade signs (0.7 m) are below what the gameplay camera resolves (reviewer, 2026-12-12): the rule and palette stay,
# the output leaves them out until a near-camera detail level exists.
BLADES_DRAWN = False
FASCIA_H, FASCIA_D = 0.45, 0.06  # tier-2 fascia: height at most, depth (Estimated)
TIER2_SYNTHETIC = (
    False  # draw fascias in the lightened kind palette too (off: chains only, the project 2026-12-12)
)
SHOP_STREETS = {"pedestrian", "living_street"}
BLOCK_M = (
    15.0  # a facade is blocked when another footprint at least as tall stands within this along its normal,
)
# this side of the first street centreline
STREET_M = 18.0  # ... and faces a street when a road runs within this of a point 6 m out
LETTER_H = 0.42
EVIDENCE = (
    "Business signs. OSM {snapshot}: kind, name, brand and level Observed; host building and street-facing free "
    "facade Derived; window rows Derived from the game's facade layout; ground floor per premise; band, letter "
    "and plate sizes Estimated; chain colours per field in the city profile (Observed where read from a "
    "recorded exterior, else Estimated); kind palette Synthetic"
)
MIN_LETTER = 0.6  # a tier-1 sign is lowered to fit a wall strip down to this letter height, then given up
# The game's facade (game/src/fabric-materials.js paintFacade, building-fabric.js appendOrdinaryBuilding): the wall from
# the sill to the wall top carries one texture row per storey; per family, the window opening with its frame and sill
# spans these texture rows of 128, counted from the storey's top. Ported so a sign never crosses an opening.
WINDOW_ROWS = {
    "plaster": (24.5, 107.5),
    "brick": (31.5, 100.5),
    "timber": (31.5, 100.5),
    "panel": (31.5, 106.5),
    "office": (3.0, 100.0),
    "hall": (12.0, 52.0),
    "default": (24.0, 104.0),
}
GLAZED = {"office"}  # a curtain wall: letters stand on the glass, no strip to find
# A shopfront's wall is two textures (building-fabric.js): the shop floor, a little taller than the storeys above it,
# and the storeys above, each tile painted per its own height. On the shop floor the fascia is rows 12 to 32 and the
# display windows rows 42 to 116; the awning of the third bay starts at row 36, so the opening is counted from 36.
# An upper storey's window with its surround and sill spans rows 26 to 102.
SHOP_FASCIA = (12.0, 32.0)
SHOP_OPENINGS = (36.0, 116.0)
SHOP_UPPER = (26.0, 102.0)


def facade_storeys(props):
    """The game's wall layout of a building: the eave, the wall top and the storeys from the ground up, each
    (top, height, window rows of 128 counted from its top), in metres above the building's base."""
    height = float(props.get("height_m") or props.get("height") or 12.0)
    fabric = props.get("fabric") or {}
    family, flat = fabric.get("family", "default"), fabric.get("roof") == "flat"
    shop = family == "shopfront"
    plant = not props.get("roof_plan") and flat and height > 7 and family in ("office", "panel", "hall")
    cap, sill = min(0.25, height * 0.06), min(height * 0.08, 0.48)
    eave = (
        height - (0.8 if plant else 0.0) if flat else height * 0.85
    )  # pitched roofs: the eave, approximately
    wall_top = eave - cap
    floors = props.get("floors")
    levels = max(
        1,
        int(floors)
        if floors
        else round((wall_top - sill - (0.8 if shop else 0.0)) / (6.5 if family == "hall" else 3.25)),
    )
    storey = (wall_top - sill) / levels
    if not shop:
        rows = WINDOW_ROWS.get(family, WINDOW_ROWS["default"])
        storeys = [(sill + (k + 1) * storey, storey, rows) for k in range(levels)]
        return dict(eave=eave, wall_top=wall_top, sill=sill, family=family, storeys=storeys)
    ground = (
        max(storey, min(storey * 1.25, 4.2, wall_top - sill - 2.7 * (levels - 1)))
        if levels > 1
        else wall_top - sill
    )
    storeys = [(sill + ground, ground, SHOP_OPENINGS)]
    upper = (wall_top - sill - ground) / (levels - 1) if levels > 1 else 0.0
    storeys += [(sill + ground + (k + 1) * upper, upper, SHOP_UPPER) for k in range(levels - 1)]
    return dict(eave=eave, wall_top=wall_top, sill=sill, family=family, storeys=storeys, ground=ground)


def wall_strips(props):
    """The facade's free bands by the game's layout: the parapet above the top window row, the wall strip between the
    two top rows and the top storey's glass; heights in metres above the building's base."""
    layout = facade_storeys(props)
    family, eave, storeys = layout["family"], layout["eave"], layout["storeys"]
    top, storey, (y0, y1) = storeys[-1]
    top_row_top = top - storey * y0 / 128
    top_row_bottom = top - storey * y1 / 128
    below_top = None
    if len(storeys) > 1:
        below, height_below, (below_y0, _) = storeys[-2]
        below_top = below - height_below * below_y0 / 128
    return dict(
        parapet=(top_row_top, eave),
        between=(below_top, top_row_bottom) if len(storeys) > 1 else None,
        glass=(top_row_bottom, top_row_top),
        glazed=family in GLAZED,
        family=family,
        storey=storey,
    )


GLYPH_W = {"M": 5, "W": 5, "N": 4, " ": 1}


def premise_kind(t):
    if t.get("shop") and t["shop"] not in ("no", "vacant"):
        return "shop:" + t["shop"]
    if t.get("amenity") in AMENITY:
        return "amenity:" + t["amenity"]
    if t.get("tourism") in LODGING:
        return "tourism:" + t["tourism"]
    if t.get("office") and t["office"] != "no":
        return "office:" + t["office"]
    if t.get("craft"):
        return "craft:" + t["craft"]
    return None


def read_premises(path, bbox):
    """Named premises inside bbox from an OSM extract: points and closed ways (their centroid)."""
    import osmium

    w, s, e, n = bbox
    out = []
    processor = (
        osmium.FileProcessor(str(path))
        .with_locations()
        .with_filter(osmium.filter.KeyFilter("shop", "amenity", "tourism", "office", "craft"))
    )
    for o in processor:
        t = dict(o.tags)
        kind = premise_kind(t)
        if not kind or not t.get("name"):
            continue
        if o.is_node():
            lon, lat, element, ring = o.location.lon, o.location.lat, f"node/{o.id}", None
        elif o.is_way() and o.is_closed():
            try:
                ring = [(nd.lon, nd.lat) for nd in o.nodes]
            except osmium.InvalidLocationError:
                continue
            lon, lat, element = (
                sum(p[0] for p in ring) / len(ring),
                sum(p[1] for p in ring) / len(ring),
                f"way/{o.id}",
            )
        else:
            continue
        if not (w <= lon <= e and s <= lat <= n):
            continue
        out.append(
            dict(
                kind=kind,
                name=t["name"],
                brand=t.get("brand"),
                wikidata=t.get("brand:wikidata"),
                level=t.get("level") or t.get("addr:floor"),
                building=bool(t.get("building")) and ring is not None,
                osm=element,
                lon=lon,
                lat=lat,
                ring=ring,
                street=t.get("addr:street"),
            )
        )
    return out


def read_way_names(path, bbox):
    """{way id: the OSM name} for named highways touching bbox. A scene may carry a road's English name (name:en);
    premises carry the local addr:street, so street matching uses the extract's own name."""
    import osmium

    w, s, e, n = bbox
    out = {}
    processor = (
        osmium.FileProcessor(str(path)).with_locations().with_filter(osmium.filter.KeyFilter("highway"))
    )
    for o in processor:
        if not o.is_way() or not o.tags.get("name"):
            continue
        try:
            if any(w <= nd.lon <= e and s <= nd.lat <= n for nd in o.nodes):
                out[o.id] = o.tags["name"]
        except osmium.InvalidLocationError:
            continue
    return out


def ground_strip(props):
    """The wall strip between the ground floor's openings and the first floor's, by the game's facade layout
    (wall_strips), in metres above the building's base; the eave for a one-storey building. A shopfront's strip is
    its fascia, the band above the display windows that the shop floor's texture paints for a sign."""
    layout = facade_storeys(props)
    storeys = layout["storeys"]
    top, storey, (y0, y1) = storeys[0]
    if layout["family"] == "shopfront":
        return top - storey * SHOP_FASCIA[1] / 128, top - storey * SHOP_FASCIA[0] / 128
    lo = top - storey * y0 / 128
    if len(storeys) > 1:
        upper_top, upper_storey, (_, upper_y1) = storeys[1]
        return lo, upper_top - upper_storey * upper_y1 / 128
    return lo, layout["eave"]


def lighten(hex_colour, share):
    """Mix a colour with white: share 0 keeps it, 1 is white."""
    r, g, b = (int(hex_colour[k : k + 2], 16) for k in (1, 3, 5))
    return "#%02x%02x%02x" % tuple(round(c + (255 - c) * share) for c in (r, g, b))


def luminance(hex_colour):
    r, g, b = (int(hex_colour[k : k + 2], 16) / 255 for k in (1, 3, 5))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def fascia_colour(chain, kind_colours):
    """The ground-floor fascia's colour and its status: the lightest colour a chain's recorded exterior shows
    (Observed), unless that exterior records a dark fascia; else the kind palette lightened (Synthetic)."""
    if chain and chain.get("no_fascia"):
        return None, "not drawn: the chain is a fixture (no fascia on a host wall)"
    if chain:
        observed = [
            chain[k]
            for k in ("band", "text", "letters", "plate_colour")
            if chain.get(k)
            and "Observed"
            in str((chain.get("colour_status") or {}).get(k.replace("plate_colour", "plate"), ""))
        ]
        if chain.get("dark_fascia") and chain.get("band"):
            return chain["band"], "Observed (dark fascia on the recorded exterior)"
        if observed:
            return max(observed, key=luminance), "Observed (chain exterior)"
        light = max((chain[k] for k in ("band", "text", "plate_colour") if chain.get(k)), key=luminance)
        return light, "Estimated (chain colour, not reviewed)"
    return lighten(kind_colours["band"], 0.55), "Synthetic (kind palette, lightened)"


def hotel_main_use(p, f, poly, frame):
    """Why a hotel is its building's main use, or None: the host is tagged as a hotel (Observed), the premise is
    the building itself, the premise's own footprint covers most of the host, or the host carries the hotel's name."""
    props = f["properties"]
    if props.get("building_type") == "hotel":
        return "host building tagged building=hotel"
    if p["building"]:
        return "the premise is the building"
    if p["ring"]:
        from shapely.geometry import Polygon

        own = Polygon([frame.to(c) for c in p["ring"]])
        if own.is_valid and own.intersection(poly).area >= 0.5 * poly.area:
            return "the premise's footprint covers most of the host"
    name, host = (p["name"] or "").casefold(), (props.get("name") or "").casefold()
    if name and host and (name in host or host in name):
        return "the host building carries the hotel's name"
    return None


def lettering(text, max_chars):
    """Capitals the fascia lettering draws (base glyphs; digits and signs dropped), cut to fit."""
    base = "".join(c for c in unicodedata.normalize("NFD", text.upper()) if not unicodedata.combining(c))
    if "Š" in text.upper():
        base = "".join("Š" if a == "Š" else b for a, b in zip(text.upper(), base))
    clean = re.sub(r"[^A-ZŠ ]+", " ", base)
    clean = re.sub(r" +", " ", clean).strip()
    return clean[:max_chars].strip()


def letters_width(text, height):
    return sum(GLYPH_W.get(c, 3) + 1 for c in text) * height / 5


def vertices_of(part):
    """Count the non-indexed triangles emitted by game/src/business-signs.js."""
    if part["kind"] == "box":
        return 36
    if part["kind"] == "fascia-letters":
        # One quad per continuous stroke in a row of station-lettering.js, plus the caron.
        rows = dict(
            zip(
                "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
                (8, 7, 5, 8, 5, 5, 7, 9, 5, 6, 9, 5, 13, 10, 8, 6, 7, 8, 5, 5, 9, 9, 13, 9, 7, 5),
            )
        )
        return sum(
            rows.get(unicodedata.normalize("NFD", c)[0], 0) * 6 + (3 if c == "Š" else 0) for c in part["text"]
        )
    return 0


def compile_signs(
    scene,
    premises,
    profile,
    names,
    models,
    snapshot=None,
    fabric_of=None,
    form="city",
    streets=None,
    tiers=(1, 2),
    way_names=None,
    tier2_style="fascia",
    retail=None,
    verified_only=False,
):
    """See _compile_signs. A failure names the premise and its host building, so a whole-area run that stops says
    and the affected record."""
    at = {}
    try:
        return _compile_signs(
            scene,
            premises,
            profile,
            names,
            models,
            snapshot,
            fabric_of,
            form,
            streets,
            tiers,
            way_names,
            tier2_style,
            at,
            retail,
            verified_only,
        )
    except Exception as error:
        raise RuntimeError(
            f"business signs failed at premise {at.get('osm')} ({at.get('name')!r}, "
            f"{at.get('kind')}) on host building {at.get('host')}: {error!r}"
        ) from error


def _compile_signs(
    scene,
    premises,
    profile,
    names,
    models,
    snapshot,
    fabric_of,
    form,
    streets,
    tiers,
    way_names,
    tier2_style,
    at,
    retail=None,
    verified_only=False,
):
    """Add one architecture model per premise (its target a new geography point on the facade). Returns metrics."""
    lon0, lat0 = (scene["bbox"][0] + scene["bbox"][2]) / 2, (scene["bbox"][1] + scene["bbox"][3]) / 2
    frame = Frame(lon0, lat0)
    buildings = []
    for f in scene["buildings"]["features"]:
        if f["geometry"]["type"] != "Polygon":
            continue
        poly = shape(
            dict(type="Polygon", coordinates=[[frame.to(c) for c in f["geometry"]["coordinates"][0]]])
        )
        if poly.is_valid and poly.area > 10:
            buildings.append((f, poly))

    # Streets a sign can face: roads, and the pedestrian and living streets the scene keeps as paths (old-town
    # Sample Street, pilot 2026-12-12).
    def is_street(props):
        return props.get("kind") == "road" or (
            props.get("kind") == "path" and props.get("highway") in SHOP_STREETS
        )

    roads = [
        LineString([frame.to(c) for c in f["geometry"]["coordinates"]])
        for f in scene["geography"]["features"]
        if is_street(f["properties"])
        and f["geometry"]["type"] == "LineString"
        and len(f["geometry"]["coordinates"]) > 1
    ]
    way_names = way_names or {}
    named_roads = [
        (
            way_names.get(f["properties"].get("osmId")) or f["properties"]["name"],
            LineString([frame.to(c) for c in f["geometry"]["coordinates"]]),
        )
        for f in scene["geography"]["features"]
        if is_street(f["properties"])
        and f["properties"].get("name")
        and f["geometry"]["type"] == "LineString"
        and len(f["geometry"]["coordinates"]) > 1
    ]
    reserved = {m["target"] for m in models}
    counts = dict(
        premises=len(premises),
        drawn=0,
        shopfronts=0,
        blades=0,
        hotels=0,
        named=0,
        skipped_upper=0,
        no_building=0,
        vertices=0,
        ground=dict(Observed=0, Derived=0, Estimated=0),
    )
    taken = {}  # (building id, edge index) -> metres of the edge already used
    by_building = {}  # building id -> (origin xy, Model, [premise records])
    records_skip = []
    inventory_only = []  # premises kept without a drawn sign, with the reason
    per_street = {}
    # Verified retail signs (harness/retail.py, the city's retail profile): a premise listed there is drawn as its
    # recorded exterior shows, on the frontage nearest the recorded point; with verified_only nothing else is drawn
    verified = {site["premise"]: site for site in (retail or {}).get("signs", [])}
    for p in sorted(premises, key=lambda r: (r["kind"] != "tourism:hotel", r["osm"])):
        at.clear()
        at.update(osm=p["osm"], name=p["name"], kind=p["kind"])
        if p["kind"].startswith("tourism:"):
            # Lodging signs belong to the hotel architecture: never here.
            counts["lodging_excluded"] = counts.get("lodging_excluded", 0) + 1
            continue
        site = verified.get(p["osm"])
        if verified_only and not site:
            counts["not_verified"] = counts.get("not_verified", 0) + 1
            continue
        # The street a premise belongs to: its address (Observed), else the nearest named road within 30 m (Derived).
        if p.get("street"):
            p["street_source"] = "Observed (addr:street)"
        else:
            here = Point(frame.to((p["lon"], p["lat"])))
            near = min(((line.distance(here), name) for name, line in named_roads), default=(None, None))
            p["street"] = near[1] if near[0] is not None and near[0] <= 30 else None
            p["street_source"] = "Derived (nearest named road within 30 m)" if p["street"] else None
        if streets is not None:
            if p["street"] not in streets:
                counts["other_streets"] = counts.get("other_streets", 0) + 1
                continue
            row = per_street.setdefault(
                p["street"], dict(premises=0, tier1=[], tier2=0, skipped=[], vertices=0, parts=0, hosts=set())
            )
            row["premises"] += 1
        level = (p["level"] or "").split(";")[0].strip()
        if level and level not in ("0", "-0", "0.5") and not p["kind"].startswith("tourism:"):
            counts["skipped_upper"] += 1
            if streets is not None:
                per_street[p["street"]]["skipped"].append(
                    dict(
                        name=p["name"],
                        osm=p["osm"],
                        lon=p["lon"],
                        lat=p["lat"],
                        reason=f"level {level}: not the ground floor",
                    )
                )
            continue
        pt = Point(frame.to((p["lon"], p["lat"])))
        host, evidence = None, None
        for f, poly in buildings:
            if p["building"] and p["ring"] and poly.contains(pt):
                host, evidence = (f, poly), "Observed"
                break
            if poly.contains(pt):
                host, evidence = (f, poly), "Observed" if level in ("0", "-0") else "Derived"
                break
        if host is None:
            near = min(
                ((poly.distance(pt), (f, poly)) for f, poly in buildings),
                default=(None, None),
                key=lambda x: x[0],
            )
            if near[0] is None or near[0] > 12:
                counts["no_building"] += 1
                if streets is not None:
                    per_street[p["street"]]["skipped"].append(
                        dict(
                            name=p["name"],
                            osm=p["osm"],
                            lon=p["lon"],
                            lat=p["lat"],
                            reason="no footprint within 12 m",
                        )
                    )
                continue
            host, evidence = near[1], "Estimated"
        f, poly = host
        at["host"] = f["id"]
        height = float(f["properties"].get("height_m") or f["properties"].get("height") or 12.0)
        # Tier 1 needs a commercial kind that carries building-scale lettering AND a large format: a hotel; else the
        # premise mapped with a footprint or area of its own, or a chain branch whose name has no small-format marker
        # (city configuration, Estimated). Offices and public buildings get no invented parapet letters
        # (reviewer, 2026-12-12: "no exaggeration"); a mapped sign or a recorded exterior would be Observed evidence.
        small = any(
            m.lower() in (p["name"] or "").lower().split() for m in profile.get("small_format_markers", [])
        )
        main_use = "unknown (the main-use test applies to hotels)"
        fascia_status = None
        observed = profile.get("observed_signs", {}).get(p["osm"])
        if observed:
            # A building sign seen on a recorded exterior: Observed evidence, whatever the rule would say.
            main_use = f"Observed building sign ({observed['references'][0]['url']})"
            large = observed.get("tier", 1) == 1
        elif p["kind"] == "tourism:hotel":
            # A hotel gets a building sign only where it is the building's main use (reviewer, 2026-12-12): kind
            # alone is not enough; a small hotel in a mixed building is a ground-floor premise like any other.
            main_use = hotel_main_use(p, f, poly, frame)
            large = main_use is not None
            main_use = main_use or "not the building's main use"
        else:
            large = bool(p["ring"]) or (bool(profile["chains"].get(p["wikidata"] or "")) and not small)
        tier = 1 if (p["kind"] in TIER1 and large) else 2
        if site:
            tier = site.get("tier", 2)  # a verified ground-floor sign never climbs to the top storeys
        if p["kind"] == "tourism:hotel" and tier == 2:
            counts["hotels_not_main_use"] = counts.get("hotels_not_main_use", 0) + 1
        if tier == 1:
            letter = max(1.0, min(1.6, height / 20))
            sign_y = max(
                BAND_Y + 1.0, height - letter / 2 - 0.6
            )  # for the blocking test; placed on a strip below
        else:
            sign_y = BAND_Y
        # Facades that face a street and that nothing blocks at the sign's height: the outward ray from three points
        # of the segment meets no other footprint at least as tall within BLOCK_M, and a street lies within reach.
        ring = list(poly.exterior.coords)
        candidates = []
        for i, (a, b) in enumerate(zip(ring, ring[1:])):
            edge = LineString([a, b])
            if edge.length < (6.0 if tier == 1 else 3.0):
                continue
            mx, my = (a[0] + b[0]) / 2, (a[1] + b[1]) / 2
            nx, ny = (b[1] - a[1]) / edge.length, -(b[0] - a[0]) / edge.length
            if poly.contains(Point(mx + nx * 0.5, my + ny * 0.5)):
                nx, ny = -nx, -ny
            blocked = False
            for t in (0.2, 0.5, 0.8):
                q = edge.interpolate(t, normalized=True)
                # The ray stops at the first street centreline it crosses: the building across a street faces
                # the sign, it does not block it (pilot, Sample Street, 2026-12-12: narrow old-town streets).
                reach = BLOCK_M
                full = LineString(
                    [(q.x + nx * 0.3, q.y + ny * 0.3), (q.x + nx * BLOCK_M, q.y + ny * BLOCK_M)]
                )
                for r in roads:
                    if full.intersects(r):
                        cut = full.intersection(r)
                        for piece in getattr(cut, "geoms", [cut]):
                            reach = min(reach, 0.3 + Point(full.coords[0]).distance(piece))
                ray = LineString([(q.x + nx * 0.3, q.y + ny * 0.3), (q.x + nx * reach, q.y + ny * reach)])
                for g, other in buildings:
                    if other is poly:
                        continue
                    if float(
                        g["properties"].get("height_m") or g["properties"].get("height") or 0
                    ) >= sign_y and ray.intersects(other):
                        blocked = True
                        break
                if blocked:
                    break
            street = min((r.distance(Point(mx + nx * 6, my + ny * 6)) for r in roads), default=99.0)
            if blocked or street > STREET_M:
                continue
            out6 = Point(mx + nx * 6, my + ny * 6)
            own = min(
                (line.distance(out6) for name, line in named_roads if name == p.get("street")), default=99.0
            )
            candidates.append((i, a, b, nx, ny, edge, street, own <= STREET_M and own <= street + 3.0))
        if not candidates:
            counts["no_facade"] = counts.get("no_facade", 0) + 1
            records_skip.append(
                dict(
                    osm=p["osm"],
                    name=p["name"],
                    kind=p["kind"],
                    lon=p["lon"],
                    lat=p["lat"],
                    reason="no street-facing facade free at sign height",
                )
            )
            if streets is not None:
                per_street[p["street"]]["skipped"].append(records_skip[-1])
            continue
        # Prefer the facades that face the premise's own street (its address, else the nearest named road): a sign
        # on a back lane or a courtyard street is wrong even when that wall is free (pilot frames, 2026-12-12).
        if site:  # the frontage the recorded exterior shows: nearest the recorded point
            near = Point(frame.to(site["near"]))
            i, a, b, nx, ny, edge, _, own_street = min(candidates, key=lambda c: c[5].distance(near))
        elif any(c[7] for c in candidates):
            candidates = [c for c in candidates if c[7]]
        if site:
            pass
        elif tier == 1:  # the longest free segment on the premise's street
            i, a, b, nx, ny, edge, _, own_street = max(candidates, key=lambda c: c[5].length)
        else:  # the free segment on the premise's street nearest the premise
            i, a, b, nx, ny, edge, _, own_street = min(
                candidates,
                key=lambda c: (
                    c[5].distance(pt) + 0.3 * c[6] + 2.0 * taken.get((f["id"], c[0]), 0) / max(c[5].length, 1)
                ),
            )
        chain = profile["chains"].get(p["wikidata"] or "", None)
        colors = chain or profile["kinds"].get(p["kind"].split(":")[0], profile["kinds"]["default"])
        label = lettering(p["brand"] if chain and p["brand"] else p["name"], 28) if tier == 1 else None
        plate = bool(chain and chain.get("plate"))
        if observed:
            colors = dict(colors, letters=observed.get("letters", colors.get("letters", colors["text"])))
            plate = bool(observed.get("plate"))
        if tier == 1:
            # Never across openings: the parapet above the top window row when the letters fit there, else the wall
            # strip between the two top rows, else the larger strip with the letters lowered to fit (down to
            # MIN_LETTER); a curtain wall takes the letters on the top storey's glass. Plate or not, 0.12 m margins.
            props = (
                f["properties"]
                if f["properties"].get("fabric") or not fabric_of
                else dict(f["properties"], fabric=fabric_of(f))
            )  # the fabric stage runs later; the same rules
            strips = wall_strips(props)
            margin = 0.3 if plate else 0.12
            fits = lambda band: band and band[1] - band[0] - 2 * margin  # noqa: E731
            if strips["glazed"]:
                where, band = "on the top storey's glass", strips["glass"]
            elif fits(strips["parapet"]) >= letter:
                where, band = "on the parapet above the top window row", strips["parapet"]
            elif fits(strips["between"]) and fits(strips["between"]) >= letter:
                where, band = "on the wall strip between the two top window rows", strips["between"]
            else:
                # Only strips that exist: a one-storey facade has no strip between rows (None), and an absent strip
                # must never win over a present one that fits badly.
                present = [
                    (name, b)
                    for name, b in (
                        ("on the parapet, letters lowered to fit", strips["parapet"]),
                        ("on the wall strip between the top rows, letters lowered to fit", strips["between"]),
                    )
                    if b is not None
                ]
                where, band = max(present, key=lambda c: fits(c[1])) if present else (None, None)
            letter = round(min(letter, fits(band), 0.8 * (band[1] - band[0])), 2) if band is not None else 0.0
            if letter < MIN_LETTER:
                counts["no_strip"] = counts.get("no_strip", 0) + 1
                records_skip.append(
                    dict(
                        osm=p["osm"],
                        name=p["name"],
                        kind=p["kind"],
                        lon=p["lon"],
                        lat=p["lat"],
                        reason=f"no wall strip takes {MIN_LETTER} m letters ({strips['family']} facade)",
                    )
                )
                if streets is not None:
                    per_street[p["street"]]["skipped"].append(records_skip[-1])
                continue
            sign_y = round((band[0] + band[1]) / 2, 3)
            while label and letters_width(label, letter) > edge.length - 1.0:
                label = label[:-1].strip()
            length = min(edge.length - 0.6, (letters_width(label, letter) if label else 6.0) + 1.2)
        else:
            cap = 8.0 if p["kind"].startswith("shop:supermarket") else 6.0
            length = max(2.0, min(edge.length - 1.0, cap))
        if site:
            length = (
                sum(letters_width(text, site["letter_m"]) for text, _ in site["runs"])
                + 2 * site["plate"]["pad"]
            )
        used = taken.get((f["id"], i), 0.0)
        along = (
            edge.project(Point(frame.to(site["near"])))
            if site
            else edge.project(pt)
            if tier == 2
            else edge.length / 2
        )
        along = (
            min(max(along, length / 2 + 0.3), edge.length - length / 2 - 0.3)
            if edge.length > length + 0.6
            else edge.length / 2
        )
        if tier == 2 and used and abs(along - used) < length:
            along = min(edge.length - length / 2 - 0.3, used + length + 0.4)
        if tier == 2:
            taken[(f["id"], i)] = along + length / 2
        foot = edge.interpolate(along)
        if f["id"] not in by_building:
            c = poly.centroid
            by_building[f["id"]] = ((c.x, c.y), Model(), [])
        (cx, cy), model, records = by_building[f["id"]]
        first_part = len(model.parts)
        fx, fz = foot.x - cx, -(foot.y - cy)
        yaw = math.atan2(nx, -ny)  # the part's local +z (its face) along the outward normal (x east, z south)
        out = lambda d: (fx + nx * d, fz - ny * d)  # noqa: E731  (east, south) from the origin, outward
        if site:
            # A verified sign: a plate with lettering in coloured runs on the ground-floor strip above the openings,
            # lifted by the footprint's base as the fascia is; the residential or historic facade above stays its own.
            props2 = (
                f["properties"]
                if f["properties"].get("fabric") or not fabric_of
                else dict(f["properties"], fabric=fabric_of(f))
            )
            lo, hi = ground_strip(props2)
            letter = site["letter_m"]
            fy = site.get("y_m", (lo + hi) / 2)
            if scene.get("terrain"):
                from .scene_tiles import elevation

                ground = lambda lon_lat: elevation(scene["terrain"], 0, *lon_lat)  # noqa: E731
                base = max(ground(c) for c in f["geometry"]["coordinates"][0])
                fy += base - ground(frame.back((foot.x, foot.y)))
            plate_h = letter + 2 * site["plate"]["pad"]
            ox, oz = out(BAND_D / 2 + 0.02)
            model.box(
                (ox, round(fy, 3), oz),
                (round(length, 3), round(plate_h, 3), BAND_D),
                site["plate"]["color"],
                yaw,
            )
            run_x = -length / 2 + site["plate"]["pad"]
            ex, ez = (b[0] - a[0]) / edge.length, -(b[1] - a[1]) / edge.length  # along the edge (east, south)
            # Lettering reads along the part's local +x, (cos yaw, -sin yaw); flip the walk when the edge runs the other way.
            flip = 1 if ex * math.cos(yaw) + ez * -math.sin(yaw) >= 0 else -1
            lx0, lz0 = out(BAND_D + 0.035)
            for text, ink in site["runs"]:
                w = letters_width(text, letter)
                d = (run_x + w / 2) * flip
                model.parts.append(
                    dict(
                        kind="fascia-letters",
                        text=text,
                        height=letter,
                        color=ink,
                        center=[round(lx0 + ex * d, 4), round(fy, 4), round(lz0 + ez * d, 4)],
                        yaw=round(yaw, 5),
                    )
                )
                run_x += w
            label, plate, where, sign_y = (
                "".join(t for t, _ in site["runs"]),
                True,
                "verified ground-floor sign",
                fy,
            )
            counts["verified"] = counts.get("verified", 0) + 1
        elif tier == 1:
            # The game stands a building on the highest ground under its footprint and a part on the ground at its
            # own vertex: lift the sign by that difference so it keeps to the wall strip on a slope.
            if scene.get("terrain"):
                from .scene_tiles import elevation

                ground = lambda lon_lat: elevation(scene["terrain"], 0, *lon_lat)  # noqa: E731
                base = max(ground(c) for c in f["geometry"]["coordinates"][0])
                sign_y = round(sign_y + base - ground(frame.back((foot.x, foot.y))), 3)
            # A backing plate only where the chain's own sign is a plate (city profile: Observed from a recorded
            # exterior, or Estimated); otherwise the letters stand on the wall or the glass in the chain's letter
            # colour, else the lighter of the two colours.
            if plate:
                ox, oz = out(BAND_D / 2 + 0.02)
                model.box(
                    (ox, sign_y, oz),
                    (length, letter + 2 * margin, BAND_D),
                    colors.get("plate_colour", colors["band"]),
                    yaw,
                )
                ink, depth = colors.get("letters", colors["text"]), BAND_D + 0.035
            else:
                ink = colors.get("letters") or max(
                    (colors["band"], colors["text"]),
                    key=lambda c: sum(int(c[k : k + 2], 16) for k in (1, 3, 5)),
                )
                depth = 0.06
            if label:
                lx, lz = out(depth)
                model.parts.append(
                    dict(
                        kind="fascia-letters",
                        text=label,
                        height=letter,
                        color=ink,
                        center=[round(lx, 4), round(sign_y, 4), round(lz, 4)],
                        yaw=round(yaw, 5),
                    )
                )
                counts["named"] += 1
            counts["tier1"] = counts.get("tier1", 0) + 1
        elif tier2_style == "fascia":
            # Tier 2, reworked (the project, 2026-12-12): no dark shopfront plate over the facade's own windows; a thin
            # fascia in the premise's light colour on the wall strip above the ground-floor openings.
            props2 = (
                f["properties"]
                if f["properties"].get("fabric") or not fabric_of
                else dict(f["properties"], fabric=fabric_of(f))
            )
            lo, hi = ground_strip(props2)
            fascia_h = round(max(0.25, min(FASCIA_H, 0.8 * (hi - lo))), 2)
            fy = (lo + hi) / 2
            if scene.get("terrain"):
                from .scene_tiles import elevation

                ground = lambda lon_lat: elevation(scene["terrain"], 0, *lon_lat)  # noqa: E731
                base = max(ground(c) for c in f["geometry"]["coordinates"][0])
                fy += base - ground(frame.back((foot.x, foot.y)))
            fcolour, fascia_status = fascia_colour(
                chain, profile["kinds"].get(p["kind"].split(":")[0], profile["kinds"]["default"])
            )
            if fascia_status.startswith("not drawn"):
                counts["tier2_not_drawn"] = counts.get("tier2_not_drawn", 0) + 1
                inventory_only.append(
                    dict(
                        osm=p["osm"],
                        name=p["name"],
                        kind=p["kind"],
                        street=p.get("street"),
                        ground_floor=evidence,
                        reason=fascia_status,
                    )
                )
            elif fascia_status.startswith("Synthetic") and not TIER2_SYNTHETIC:
                # Only chain colours read on a facade (the project, 2026-12-12: «Только у сетей»): a premise without a
                # chain colour gets no fascia; it stays in the inventory with the reason.
                fascia_status = "not drawn: no chain colour (the kind palette is Synthetic)"
                counts["tier2_not_drawn"] = counts.get("tier2_not_drawn", 0) + 1
                inventory_only.append(
                    dict(
                        osm=p["osm"],
                        name=p["name"],
                        kind=p["kind"],
                        street=p.get("street"),
                        ground_floor=evidence,
                        reason=fascia_status,
                    )
                )
            else:
                ox, oz = out(FASCIA_D / 2 + 0.02)
                model.box((ox, round(fy, 3), oz), (length, fascia_h, FASCIA_D), fcolour, yaw)
                counts["tier2"] = counts.get("tier2", 0) + 1
        else:
            ox, oz = out(BAND_D / 2 + 0.02)
            model.box((ox, BAND_Y, oz), (length, BAND_H, BAND_D), colors["band"], yaw)
            if (
                chain
            ):  # the chain's second colour as a stripe: colour cues only, no lettering on the ground floor
                sx, sz = out(BAND_D + 0.03)
                model.box((sx, BAND_Y - 0.18, sz), (length * 0.9, 0.12, 0.03), colors["text"], yaw)
            if evidence in ("Observed", "Derived") and p["kind"].startswith(SHOPFRONT):
                gx, gz = out(0.05)
                model.box((gx, 1.45, gz), (length, 2.5, 0.06), "#25303a", yaw)
                counts["shopfronts"] += 1
            if p["kind"] in BLADE and BLADES_DRAWN:
                bx, bz = out(0.55)
                ex, ez = (
                    (b[0] - a[0]) / edge.length * (length / 2),
                    -(b[1] - a[1]) / edge.length * (length / 2),
                )
                model.box((bx + ex, 3.05, bz + ez), (0.06, 0.7, 0.7), colors["band"], yaw)
                if p["kind"] == "amenity:pharmacy":
                    model.box((bx + ex, 3.05, bz + ez), (0.08, 0.5, 0.14), "#1f9a46", yaw)
                    model.box((bx + ex, 3.05, bz + ez), (0.08, 0.14, 0.5), "#1f9a46", yaw)
                counts["blades"] += 1
            counts["tier2"] = counts.get("tier2", 0) + 1
        for part in model.parts[first_part:]:
            part["tier"] = tier  # the game's switch (off / tier 1 / both) filters parts by this
        if streets is not None:
            row = per_street[p["street"]]
            if tier == 1:
                row["tier1"].append(p["name"])
            elif fascia_status and fascia_status.startswith("not drawn"):
                row["tier2_not_drawn"] = row.get("tier2_not_drawn", 0) + 1
            else:
                row["tier2"] += 1
            row["parts"] += len(model.parts) - first_part
            row["vertices"] += sum(vertices_of(part) for part in model.parts[first_part:])
            row["hosts"].add(f["id"])
        counts["hotels"] += p["kind"] == "tourism:hotel"
        counts["ground"][evidence] += 1
        counts["drawn"] += 1
        records.append(
            dict(
                osm=p["osm"],
                name=p["name"],
                kind=p["kind"],
                tier=tier,
                ground_floor=evidence,
                chain=bool(chain),
                named=bool(label),
                brand=p["brand"],
                street=p["street"],
                parts=len(model.parts) - first_part,
                main_use=main_use,
                fascia=fascia_status if tier == 2 and tier2_style == "fascia" else None,
                vertices=sum(vertices_of(part) for part in model.parts[first_part:]),
                street_source=p["street_source"],
                facade=f"segment {i}, {edge.length:.0f} m, "
                + ("facing its own street" if own_street else "street-facing (not its own street)")
                + f", free at {sign_y:.1f} m"
                + (
                    f"; {where}, letters {letter} m" + (", plate" if plate else ", no plate")
                    if tier == 1
                    else ""
                ),
            )
        )
    signs, layer = [], []
    for building_id, ((cx, cy), model, records) in by_building.items():
        model.parts = [part for part in model.parts if part.get("tier") in tiers]  # frames: tier 1 only
        if form == "city" and model.parts:
            # The city form: a scene section of its own (one record per host building, parts relative to the point
            # at its footprint's centroid). The tile export merges a leaf's records into one model; the game draws
            # it on leaves only (harness/scene_tiles.py merge_business_signs; docs/FIELDWORK.md).
            counts["vertices"] += sum(vertices_of(part) for part in model.parts)
            layer.append(
                dict(
                    type="Feature",
                    id="signs-" + building_id,
                    geometry=dict(type="Point", coordinates=frame.back((cx, cy))),
                    properties=dict(
                        kind="business_signs",
                        host=building_id,
                        parts=model.parts,
                        tier1=sum(r["tier"] == 1 for r in records),
                        tier2=sum(r["tier"] == 2 for r in records),
                        sources=["https://www.openstreetmap.org/" + r["osm"] for r in records],
                        evidence=EVIDENCE.format(snapshot=snapshot or ""),
                        premises=records,
                    ),
                )
            )
            continue
        if not model.parts:
            counts["hosts_without_drawn_signs"] = counts.get("hosts_without_drawn_signs", 0) + 1
            continue
        if "signs-" + building_id in reserved:
            counts["skipped_reserved"] = counts.get("skipped_reserved", 0) + len(records)
            continue
        counts["vertices"] += sum(vertices_of(part) for part in model.parts)
        names_here = ", ".join(r["name"] for r in records)
        # The model hangs on a point at the footprint's centroid. A building overlay would draw the building as a
        # plain shell (it is meant for full facade models), and a new feature kind is game code: for the sample the
        # point takes an existing kind the game draws models on ("memorial"), named so the inspector says what it is.
        target = "signs-" + building_id
        scene["geography"]["features"].append(
            dict(
                type="Feature",
                id=target,
                geometry=dict(type="Point", coordinates=frame.back((cx, cy))),
                properties=dict(kind="memorial", name="Business signs (sample)", business_signs=len(records)),
            )
        )
        signs.append(
            dict(
                name=f"Signs: {names_here}"[:120],
                target=target,
                origin=frame.back((cx, cy)),
                parts=model.parts,
                sources=["https://www.openstreetmap.org/" + r["osm"] for r in records],
                evidence=(
                    f"Business signs sample. OSM {snapshot or ''}: kind, name and brand Observed; facade "
                    f"Derived; ground floor per premise; band, shopfront and blade Estimated; colours: chain "
                    f"cue Estimated (not reviewed), kind palette Synthetic"
                ),
                business_signs=records,
            )
        )
    models.extend(signs)
    if form == "city":
        scene["business_signs"] = dict(type="FeatureCollection", version=1, features=layer)
    counts["models"] = len(signs) or len(layer)
    counts["skipped"] = records_skip
    counts["inventory_only"] = inventory_only
    if streets is not None:
        counts["streets"] = {name: dict(row, hosts=len(row["hosts"])) for name, row in per_street.items()}
    counts["bytes"] = len(json.dumps(signs or layer, separators=(",", ":")))

    scene["metrics"]["business_signs"] = counts
    return counts
