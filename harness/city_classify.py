# SPDX-License-Identifier: GPL-3.0-or-later
"""Roof and wall colours, roof class and family of every building, as the detail renderer decides them today.

The palettes and the choice rule are ported from game/src/building-fabric.js (roof) and
game/src/fabric-materials.js (walls), including the FNV-1a seed of the feature id, so the massing level shows the
same colour as the detail tile of the same building (docs/MUNICIPAL.md). tests/test_city_massing.py checks
the palettes and the seed against the JavaScript source.
"""

import json
from pathlib import Path

ROOF_TILE = ["#9a5841", "#a76249", "#975440", "#8e6051", "#ad6c4a"]
ROOF_SHEET = ["#747d7d", "#777771", "#6c797c", "#8b7669"]
ROOF_FELT = ["#757877", "#868782", "#7a807e", "#828784"]
WALL_PALETTES = {
    "plaster": ["#dbc9ae", "#cda999", "#e3daca", "#b8c2ac", "#d2bc9a"],
    "brick": ["#a47865", "#ae8c70", "#a9947e", "#bc927c"],
    "timber": ["#a59368", "#859581", "#b59a6b", "#a68978", "#94a1a0"],
    "panel": ["#b8b7aa", "#c5bdb3", "#b4babb", "#c5b4a1"],
    "office": ["#9ca8a9", "#b4b9b4", "#91a4ac"],
    "hall": ["#a3aba9", "#ada69a", "#9dabae"],
    "service": ["#938d7e", "#ac9c8b", "#9b9f99"],
    "canopy": ["#aaa9a1"],
    "shopfront": ["#d3c6ab", "#c2b4a3", "#b4beb8", "#cbb9a0", "#a8b3a1"],
    "rendered": ["#e7e3d8", "#eadfb4", "#cfdcc6", "#c4d1da", "#ddd0b4"],
    "kindergarten": ["#eadbc7", "#ddd6be"],
    "school": ["#b9886c", "#d2bd9b"],
    "university": ["#b1b8b7", "#c5c6bc"],
    "academic-court": ["#e1cfae", "#e7dcc6"],
}
NAMES = json.loads((Path(__file__).with_name("css_colors.json")).read_text())["colors"]


def seed_for(identifier):
    """building-fabric.js seedFor: FNV-1a over the UTF-16 code units of the id (first unit per code point)."""
    seed = 2166136261
    for character in str(identifier):
        code = ord(character)
        if code > 0xFFFF:  # String iteration yields code points; charCodeAt(0) is the high surrogate
            code = 0xD800 + ((code - 0x10000) >> 10)
        seed = ((seed ^ code) * 16777619) & 0xFFFFFFFF
    return seed


def mapped_color(value):
    """fabric-materials.js mappedColor: a #rrggbb hex or a CSS colour name, else None."""
    name = (value or "").lower() if isinstance(value, str) else None
    if not name:
        return None
    if len(name) == 7 and name[0] == "#" and all(c in "0123456789abcdef" for c in name[1:]):
        return name
    return NAMES.get(name) and name


def to_hex(value):
    return NAMES.get(value, value)


def roof_finish(props, family, roof, seed):
    plan = props.get("roof_plan") or {}
    finish = props.get("finish") or {}
    if plan.get("finish"):
        return plan["finish"]
    if finish.get("roof_material") == "roof_tiles":
        return "tile"
    if finish.get("roof_material"):
        return "metal"
    if chosen := (props.get("fabric") or {}).get("roof_finish"):  # the city's default roof finish of the family
        return chosen
    if roof == "flat":
        return "felt"
    if family == "academic-court" or (family in {"plaster", "brick", "shopfront"} and (seed >> 12) % 6):
        return "tile"
    return "metal"


def roof_color(props, family, roof, identifier):
    """(hex, finish, provenance status) of the roof, as appendOrdinaryBuilding."""
    seed = seed_for(identifier)
    kind = roof_finish(props, family, roof, seed)
    palette = ROOF_FELT if kind == "felt" else ROOF_TILE if kind == "tile" else ROOF_SHEET
    finish = props.get("finish") or {}
    plan = props.get("roof_plan") or {}
    if mapped := mapped_color(finish.get("roof_color")):
        return to_hex(mapped), kind, "Observed"
    if plan.get("color"):
        return to_hex(plan["color"]), kind, "Derived"
    return palette[(seed >> 8) % len(palette)], kind, "Synthetic"


def wall_color(props, family, identifier):
    """(hex, status): a mapped wall colour (Observed), else the fabric rule's `wall_color` (Derived), else the palette."""
    finish = props.get("finish") or {}
    if mapped := mapped_color(finish.get("wall_color")):
        return to_hex(mapped), "Observed"
    if chosen := mapped_color((props.get("fabric") or {}).get("wall_color")):
        return to_hex(chosen), "Derived"
    palette = WALL_PALETTES.get(family) or WALL_PALETTES["brick"]
    return palette[seed_for(identifier) % len(palette)], "Synthetic"


FAR_LIGHTNESS = (0.2, 1.0)  # HLS lightness kept between these in the far city (a floor only)
FAR_SATURATION = 0.8


def far_tone(value):
    """A chosen colour (a mapped one, Observed, or a city variant's palette colour, Derived) as the far city shows
    it: the average of a facade or roof, not its paint.

    Up close the detail renderer paints windows, glazing and weathering over a mapped colour; a far mass has one
    vertex colour, so `black` (a dark curtain wall) became a void and `red` a signal red. Keep the hue, hold the
    lightness within FAR_LIGHTNESS and cap the saturation at FAR_SATURATION. Synthetic palette colours are already
    within these bounds and pass unchanged, and so does any colour already inside them, whatever its source.
    """
    import colorsys

    value = value.lstrip("#")
    r, g, b = (int(value[i : i + 2], 16) / 255 for i in (0, 2, 4))
    h, l, s = colorsys.rgb_to_hls(r, g, b)
    kept_l = min(max(l, FAR_LIGHTNESS[0]), FAR_LIGHTNESS[1])
    kept_s = min(s, FAR_SATURATION)
    if (kept_l, kept_s) == (l, s):
        return "#" + value.lower()
    return "#" + "".join(f"{round(v * 255):02x}" for v in colorsys.hls_to_rgb(h, kept_l, kept_s))


def rgb(value, factor=1.0):
    value = value.lstrip("#")
    return tuple(max(0, min(255, round(int(value[i : i + 2], 16) * factor))) for i in (0, 2, 4))


def city_context(kind, height, rules):
    """The illustrative district context of a building outside the detailed scenes (configs/<city>-massing.json)."""
    for rule in rules["rules"]:
        if kind in rule["building"] and height >= rule.get("min_height_m", 0):
            return rule["context"]
    return rules["default"]
