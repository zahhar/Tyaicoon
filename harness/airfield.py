# SPDX-License-Identifier: GPL-3.0-or-later
"""Airfield surfaces from OSM aeroway features, as land-cover parcels with crisp edges.

An area with `airfield` in its configuration adds, before any other mapped surface:

- runways: `aeroway=runway` centre lines buffered by their mapped `width` (flat ends), surface from `surface`;
- taxiways: `aeroway=taxiway` centre lines buffered by `width`, else `airfield.taxiway_width_m` (Estimated);
- aprons: `aeroway=apron` areas (ways or multipolygons), surface from `surface`, else `airfield.apron_cover`; an apron
  takes precedence over the taxilanes mapped across it, which keep only their yellow centre lines, but never over a
  runway, whose surface is observed while an apron's often is not (a relation may be drawn over the runway);
- markings, where `airfield.markings` is true, sized from the ICAO Annex 14 standard (Derived), as their own small
  parcels with the rule used in `markingRule`:

  - on each runway a dashed centre line, side stripes and threshold bars (`airfield-way-ID-markings`);
  - the designation at each end, read from `ref` ("09L/27R"): two numerals and an optional letter, 9 m high, 12 m
    beyond the threshold bars and upright for a pilot on approach (`-designators`);
  - only on paved runways (grass and dirt get the surface and nothing else; a closed way is an area, surface only), and each
    marking only where it fits between the thresholds: bars need 72 m, the designations about 126 m, and:
  - on paved runways with a landing distance of at least 1,200 m, the aiming point (`-aiming-point`) and the
    touchdown zone pairs (`-touchdown-zone`), sized by AIMING_POINT_TABLE and TDZ_PAIRS (groups of 3, 3, 2, 2, 1, 1 stripes);
  - at a displaced threshold, the threshold bars and everything after them move along the runway and the
    displaced stretch gets a transverse bar and arrows (`-displaced-threshold`). The displacement is the part of the
    runway a way tagged `runway=displaced_threshold` overlaps (or continues beyond a runway end), else
    `airfield.displaced_thresholds_m`: {"WAY ID": [at the way's first node, at its last node]};
  - on taxiways a yellow centre line (`airfield-taxiway-markings`) and, at every `aeroway=holding_position` node
    beside a runway, pattern A hold bars across the taxiway (`airfield-holding-positions`);
  - where taxiway centre lines meet at more than 30 degrees (or at more than 10 to or from a runway) and the map draws
    no curve, a tangent turn arc (`airfield-taxiway-turn-arcs`). At a runway the arcs lead on and off in both
    directions and become tangent to the runway centre line; the straight taxiway line stops at the runway edge and no
    yellow ever covers white paint;
- fillets, with or without `markings`: at every junction of taxiways with each other and with a runway the inner
  corners are rounded and small enclosed pockets of grass are filled (`airfield-fillets`, Estimated, the lowest
  priority of the airfield, never over a runway, apron or paint). `fillet_radius_m` sets the radius (0 or
  `"fillets": false` turns them off), `turn_radius_m` the turn arcs and `pocket_max_m2` the largest pocket filled.

The game draws land cover as a raster baked into the leaf ground, so the surfaces follow the terrain and add no
draw calls. Values come from the area's configuration and use a local metric frame.

    "airfield": {"taxiway_width_m": 18, "apron_cover": "concrete", "markings": true,
                 "displaced_thresholds_m": {"10": [300, 0]}, "fillet_radius_m": 15, "turn_radius_m": 30}
"""

import math
import re

from shapely import union_all
from shapely.affinity import affine_transform, translate
from shapely.geometry import LineString, Point, Polygon, box
from shapely.ops import substring

from .geography_osm import _area_from_relation, _coordinates, _tags, area_extract_path, read_extract
from .osm_values import length_m

RUNWAY_COVER = {"asphalt": "asphalt", "concrete": "concrete", "paved": "asphalt"}
# Precedence in land-cover resolution, lower wins: paint over every surface, the runway over aprons drawn across it,
# aprons over the taxilanes mapped through them (taxiways outside aprons keep their own surface).
PRIORITY = {"marking": -3, "marking_yellow": -2, "marking_dark": -1.5, "runway": -1, "apron": 0, "taxiway": 1, "fillet": 2}

# Aiming point marking by landing distance available (Annex 14 5.2.5, Table 5-1; the standard gives a range for the
# length and the width, the upper-middle value of the range is taken). Rows from the longest down, each:
# (landing distance from m, first edge from the threshold m, length m, stripe width m, gap between the inner edges m).
# Paved runways under MARKING_MIN_LENGTH_M get designators only, so the table starts at that length.
MARKING_MIN_LENGTH_M = 1200.0
AIMING_POINT_TABLE = (
    (2400.0, 400.0, 60.0, 10.0, 18.0),
    (1200.0, 300.0, 45.0, 6.0, 18.0),
)
# Touchdown zone markings by landing distance (Annex 14 5.2.6, Figure 5-3): at 150 m spacing from the threshold, a
# group of rectangles on each side of the centre line, the group shrinking with the distance from the threshold. Rows:
# (landing distance from m, rectangles per side at each position from the threshold). The six-position sequence is the
# standard's; the shorter ones are Derived from it (the nearest positions keep the larger groups). Each rectangle is
# 22.5 x 1.8 m with 1.5 m between neighbours, the inner edge in line with the aiming point's. At 1.6 px/m that is
# 2.9 texels with gaps of 2.4, so the stripes stay separate in the leaf raster and no widening was needed.
TDZ_PAIRS = ((2400.0, (3, 3, 2, 2, 1, 1)), (1500.0, (3, 2, 2, 1)), (1200.0, (3, 2, 1)))
TDZ_SPACING_M, TDZ_LENGTH_M, TDZ_WIDTH_M, TDZ_BETWEEN_M = 150.0, 22.5, 1.8, 1.5
TDZ_KEEP_CLEAR_M = 50.0     # pairs on or within 50 m of the aiming point are left out (Annex 14 5.2.6.4)
THRESHOLD_FIRST_M, THRESHOLD_LENGTH_M = 6.0, 30.0
DESIGNATOR_GAP_M = 12.0     # from the end of the threshold bars to the designation (Annex 14 5.2.2.4)
CENTRE_LINE_GAP_M = 12.0    # from the end of the designation to the first centre line dash
# Designation characters (Annex 14 5.2.2, Figure 5-5, approximate): drawn at 9 m high for a runway 30 m wide or more,
# scaled down with the width to 0.6 (the strokes never under 0.8 m: the ground raster has 0.625 m texels).
NUMERAL_HEIGHT_M, NUMERAL_WIDTH_M, NUMERAL_STROKE_M, NUMERAL_GAP_M, LETTER_GAP_M = 9.0, 3.6, 1.0, 1.8, 3.0
NUMERAL_FULL_WIDTH_M, NUMERAL_MIN_SCALE = 30.0, 0.6
MAX_HEADING_ERROR_DEG = 45.0  # a ref further than this from the way's bearing (true vs magnetic) is not trusted
# Displaced threshold: a transverse bar at the threshold, arrows (shaft and 15 m head, 45 m in all) every 60 m along the
# displaced stretch, heads towards the threshold; the pattern is Derived from Annex 14 Figure 5-7, approximately.
DISPLACED_MIN_M = 3.0
ARROW_LENGTH_M, ARROW_HEAD_LENGTH_M, ARROW_PITCH_M, ARROW_SHAFT_M, ARROW_HEAD_M = 45.0, 15.0, 60.0, .9, 5.4
TRANSVERSE_BAR_M = 1.8
# Junctions. Fillets round the inner corners where taxiways meet each other or a runway (Annex 14 3.9 asks for wheel
# clearance on curves, not for a radius; the radius is Estimated): FILLET_FACTOR x the wider taxiway, 17 m for a 23 m
# taxiway, within the 15 to 35 m fillets of code C and D airports. A wedge between branches narrower than 20 degrees or
# wider than 170 degrees (a straight-through edge) gets none. An enclosed pocket of grass between branches up to
# POCKET_MAX_M2 near a junction is filled as well; a larger one is a real island and stays grass.
FILLET_FACTOR, FILLET_MIN_WEDGE_DEG, FILLET_MAX_WEDGE_DEG, POCKET_MAX_M2 = .75, 20.0, 170.0, 1000.0
FILLET_MIN_M = 2.0
# Turn arcs of the yellow centre line, tangent to both lines, where the map draws no curve: the radius that keeps the
# arc concentric with the default fillet (fillet radius + half the width = 1.25 x the width), shortened to fit half the
# straight length of either branch, never under TURN_MIN_M. Between taxiways the turn must exceed 30 degrees; to or from
# a runway 10 degrees, so that a high-speed exit gets its lead-off line.
# (The constants below the turn thresholds: the 10 degree bend test of a mapped curve, the cap on turn-backs, exits.)
TURN_FACTOR, TURN_MIN_M, TURN_MIN_DEFLECTION_DEG, EXIT_MIN_DEFLECTION_DEG = 1.25, 8.0, 30.0, 10.0
# Turns of more than 130 degrees (a Y junction taken backwards) are not drawn. A runway exit that leaves at under 60
# degrees is a high-speed exit: its lead-off arc takes EXIT_RADIUS_M (Annex 14 Attachment A, 275 m for code 1 and 2;
# the 550 m of code 3 and 4 needs a longer straight than most mapped exits have), shortened like any other.
TURN_MAX_DEFLECTION_DEG, EXIT_ANGLE_DEG, EXIT_RADIUS_M = 130.0, 60.0, 275.0
MAPPED_ARC_M = 2.0           # a third way within this distance of an arc's quarter points is the curve, mapped as its own way
CURVE_TEST_DEG = 10.0       # a branch bending more than this within 40 m of the junction is a mapped curve
JUNCTION_MERGE_M = 2.0
# Holding position, pattern A (Annex 14 5.2.10): two solid lines on the holding side, two dashed on the runway side.
# The standard's 0.15 m lines are widened to 0.3 m, for the 0.625 m texel of the ground raster (as the taxiway line).
HOLD_LINE_M, HOLD_DASH_M, HOLD_RUNWAY_RANGE_M = .3, 1.5, 400.0
# Yellow taxiway centre line and its turn arcs: the standard's 0.15 m drawn 1.25 m wide, two texels of the 1.6 px/m ground
# raster (0.625 m). A line under a texel wide is steady only when it lies along a texel row: a curve or a diagonal
# swings between 30 and 80 percent coverage from texel to texel and breaks into dots (measured: 0.6 m peaks 0.29 to
# 0.80, 1.25 m never under 0.85). The straight line and the arcs share the width, so they read as one line.
YELLOW_LINE_M = 1.25
PAINT_BORDER_M = 0.6                 # the dark border each side of yellow paint on concrete: about one 0.625 m ground texel
MIN_PIECE_M = .05           # a stretch of line shorter than this is not drawn (a degenerate paint piece)
HEADING_SPAN_M = 50.0       # the end headings of a runway are read over this length from the end, not from the first segment
# Runway centre dashes and side stripes: the standard's 0.9 m, 1.44 texels of the 1.6 px/m raster a merged city uses.
WHITE_LINE_M = .9
# A standalone scene wider than 1,280 m is rasterised more coarsely (game/src/tile-build.js tileInfo: min(1.6, 2048 /
# extent) px/m) and its thin lines may bead; widths do not follow the area's size. An area that is built only as such a
# scene can opt in with `airfield.raster_px_per_m`: the lines then take two texels (yellow) and 1.44 texels (white).
WHITE_LINE_TEXELS = WHITE_LINE_M / .625


def raster_texel_m(context, to_metric, config):
    """Metres per texel of the game's parcel raster as the area declares it with `airfield.raster_px_per_m`; None when
    it does not (the default), so nothing depends on the size of the area."""
    density = config.get("raster_px_per_m")
    if density is None:
        return None
    if isinstance(density, bool) or not isinstance(density, (int, float)) or not math.isfinite(density) or density <= 0:
        raise ValueError(f"airfield.raster_px_per_m must be a positive number of pixels per metre, got {density!r}")
    return 1.0 / density


def yellow_line_width(context, to_metric, config):
    """Width in metres of the yellow centre line and its arcs: YELLOW_LINE_M, or two texels where the area declares a
    coarser raster."""
    texel = raster_texel_m(context, to_metric, config)
    return max(YELLOW_LINE_M, 2.0 * texel) if texel else YELLOW_LINE_M


def white_line_width(context, to_metric, config):
    """Width of the runway centre dashes and side stripes: WHITE_LINE_M, or WHITE_LINE_TEXELS texels where the area
    declares a coarser raster."""
    texel = raster_texel_m(context, to_metric, config)
    return max(WHITE_LINE_M, WHITE_LINE_TEXELS * texel) if texel else WHITE_LINE_M


ARC_SAGITTA_M = .03        # how far a chord of a drawn arc may lie inside the true circle
TAXILANE_WIDTH_M = 15.0    # an `aeroway=taxilane` with no `width` (Estimated): the pavement of a taxilane that no apron covers

def _line(element, nodes, to_metric):
    try:
        coords = _coordinates(element, nodes)
    except KeyError:
        return None
    if not coords or len(coords) < 2:
        return None
    line = LineString([to_metric(x, y) for x, y in coords])
    return line if line.length >= MIN_PIECE_M else None            # two identical nodes are no line


def _valid_area(polygon):
    """The polygon made valid, or None when it encloses no area."""
    if not polygon.is_valid:
        polygon = polygon.buffer(0)
    return None if polygon.is_empty or polygon.area <= 0 else polygon


def _piece(line, start, end):
    """The stretch of `line` between two distances, or None where it is shorter than MIN_PIECE_M (substring would
    return a Point, which has no offset)."""
    start, end = max(0.0, start), min(line.length, end)
    if end - start < MIN_PIECE_M:
        return None
    piece = substring(line, start, end)
    return piece if piece.geom_type == "LineString" and piece.length >= MIN_PIECE_M else None


def _dashes(line, dash, gap, width, start=0.0, end=None):
    end = line.length if end is None else end
    pieces, s = [], start
    while s + dash <= end:
        piece = _piece(line, s, s + dash)
        if piece is not None:
            pieces.append(piece.buffer(width / 2, cap_style="flat"))
        s += dash + gap
    return pieces


def _parts(geometry):
    """The LineStrings of a line result (a LineString, or the parts of a MultiLineString) of MIN_PIECE_M or more. A
    parallel offset of a way that bends slightly can come back in parts, and every part is paint."""
    parts = getattr(geometry, "geoms", [geometry])
    return [g for g in parts if g.geom_type == "LineString" and g.length >= MIN_PIECE_M]


def _offset_stripe(line, offset, width, start, end):
    """A stripe `width` wide that follows `line` between two distances, `offset` m to its left (negative: right). Used
    along a whole way; a short stripe on a bent way is a `_chord_stripe`. The offset of the stretch can come back in
    parts, and each part is drawn (the distance is positive for either side: a negative one with "right" would land on
    the left again)."""
    piece = _piece(line, start, end)
    if piece is None:
        return []
    side = piece.parallel_offset(abs(offset), "left" if offset > 0 else "right")
    return [part.buffer(width / 2, cap_style="flat") for part in _parts(side)]


def _chord_stripe(line, offset, width, start, end):
    """A rectangle `width` wide on the straight chord between the points of `line` at two distances, `offset` m to the
    left of it (negative: right). The two sides of a centre line are mirror images by construction, so a way that bends
    slightly gets symmetric paint, and nothing depends on a parallel offset coming back in one piece."""
    start, end = max(0.0, start), min(line.length, end)
    if end - start < MIN_PIECE_M:
        return []
    a, b = line.interpolate(start), line.interpolate(end)
    return _end_stripe((a.x, a.y), _unit(b.x - a.x, b.y - a.y), offset, width, 0.0, math.hypot(b.x - a.x, b.y - a.y))


def _end_stripe(origin, along, offset, width, v0, v1):
    """A rectangle `width` wide from v0 to v1 m along the direction `along` from `origin`, `offset` m to the left of it
    (negative: right)."""
    left = (-along[1], along[0])
    corners = [(origin[0] + along[0] * v + left[0] * u, origin[1] + along[1] * v + left[1] * u)
               for v, u in ((v0, offset - width / 2), (v1, offset - width / 2), (v1, offset + width / 2), (v0, offset + width / 2))]
    return [Polygon(corners)]


def _edge_offset(runway_width, line_width):
    """Offset of a side stripe from the centre line: it keeps a 0.55 m gap to the runway edge."""
    return runway_width / 2 - .55 - line_width / 2


def _threshold(line, width_m, at_start, shift=0.0, facing=None):
    """Threshold bars: 8 + 8 stripes of 1.8 m at 1.8 m spacing, 30 m long, 6 m in from the threshold (Annex 14), which
    is the runway end moved `shift` m along the runway for a displaced threshold. The bars stand on a straight chord
    from the threshold in the direction `facing` (default: the heading over the first or last HEADING_SPAN_M, the
    direction of the designation), so a way that bends slightly near its end gets the same bars on both sides."""
    bars = []
    length = line.length
    first, last = THRESHOLD_FIRST_M + shift, THRESHOLD_FIRST_M + THRESHOLD_LENGTH_M + shift
    if _piece(line, *((first, last) if at_start else (length - last, length - first))) is None:
        return []
    threshold = line.interpolate(shift if at_start else length - shift)
    along = facing or _facing(line, at_start)
    for k in range(8):
        for sign in (1, -1):
            off = sign * (3.0 + 1.8 * 2 * k + .9)
            if off * sign > width_m / 2 - 3:
                continue
            bars += _end_stripe((threshold.x, threshold.y), along, off, 1.8, THRESHOLD_FIRST_M, THRESHOLD_FIRST_M + THRESHOLD_LENGTH_M)
    return bars


def _unit(dx, dy):
    norm = math.hypot(dx, dy) or 1.0
    return dx / norm, dy / norm


def _tangent(line, s):
    """Unit direction of the line at distance s from its start."""
    a, b = line.interpolate(max(0.0, s - 2.0)), line.interpolate(min(line.length, s + 2.0))
    return _unit(b.x - a.x, b.y - a.y)


def _frame_transform(geometry, origin, along):
    """Local metres (u to the right of the direction of travel, v along it) onto the map, x east and y north."""
    right = (along[1], -along[0])
    return affine_transform(geometry, [right[0], along[0], right[1], along[1], origin[0], origin[1]])


def _angle_between(a, b):
    return abs((a - b + 180.0) % 360.0 - 180.0)


def _arc(cx, cy, rx, ry, start, end, steps=10):
    return [(cx + rx * math.cos(math.radians(start + (end - start) * i / steps)),
             cy + ry * math.sin(math.radians(start + (end - start) * i / steps))) for i in range(steps + 1)]


def _rotated(strokes):
    return [[(1 - x, 1 - y) for x, y in stroke] for stroke in strokes]


# Designation characters as centre-line strokes on a unit square (x to the right, y up). Derived: the shapes follow
# the Annex 14 character forms (Figure 5-5) approximately, in one built-in font; no font file is read.
_SIX = [_arc(.5, .72, .5, .28, 10, 180) + _arc(.5, .28, .5, .28, 180, 540)]
GLYPHS = {
    "0": [_arc(.5, .75, .5, .25, 0, 180) + _arc(.5, .25, .5, .25, 180, 360) + [(1, .75)]],
    "1": [[(.05, .76), (.62, 1), (.62, 0)]],
    "2": [_arc(.5, .74, .5, .26, 170, -10) + [(0, 0), (1, 0)]],
    "3": [_arc(.5, .75, .5, .25, 160, -90) + _arc(.5, .25, .5, .25, 90, -160)],
    "4": [[(.72, 0), (.72, 1), (0, .3), (1, .3)]],
    "5": [[(.92, 1), (.08, 1), (.05, .55)] + _arc(.5, .3, .5, .3, 140, -150)],
    "6": _SIX,
    "7": [[(0, 1), (1, 1), (.35, 0)]],
    "8": [_arc(.5, .76, .45, .24, 0, 360), _arc(.5, .27, .5, .27, 0, 360)],
    "9": _rotated(_SIX),
    "L": [[(0, 1), (0, 0), (1, 0)]],
    "C": [_arc(.5, .75, .5, .25, 35, 180) + _arc(.5, .25, .5, .25, 180, 325)],
    "R": [[(0, 0), (0, 1), (.5, 1)] + _arc(.5, .75, .5, .25, 90, -90) + [(0, .5)], [(.45, .5), (1, 0)]],
}
# The rest of A-Z, for the stand numbers (`airfield_stands.py`: "5A", "101L", "B12"); the runway designations use only
# the characters above. Same convention: centre-line strokes on the unit square, drawn with square caps and mitred
# corners. The runway forms of C, L and R are kept as they are.
GLYPHS.update({
    "A": [[(0, 0), (.5, 1), (1, 0)], [(.2, .38), (.8, .38)]],
    "B": [[(0, 0), (0, 1), (.62, 1)] + _arc(.62, .76, .38, .24, 90, -90) + [(0, .52)],
          [(.62, .52)] + _arc(.62, .26, .38, .26, 90, -90) + [(0, 0)]],
    "D": [[(0, 0), (0, 1), (.5, 1)] + _arc(.5, .5, .5, .5, 90, -90) + [(0, 0)]],
    "E": [[(1, 1), (0, 1), (0, 0), (1, 0)], [(0, .52), (.75, .52)]],
    "F": [[(1, 1), (0, 1), (0, 0)], [(0, .52), (.75, .52)]],
    "G": [_arc(.5, .5, .5, .5, 40, 320) + [(1, .42), (.55, .42)]],
    "H": [[(0, 0), (0, 1)], [(1, 0), (1, 1)], [(0, .52), (1, .52)]],
    "I": [[(.5, 0), (.5, 1)], [(.15, 1), (.85, 1)], [(.15, 0), (.85, 0)]],
    "J": [[(.9, 1), (.9, .32)] + _arc(.5, .32, .4, .32, 0, -180)],
    "K": [[(0, 0), (0, 1)], [(1, 1), (0, .4)], [(.28, .56), (1, 0)]],
    "M": [[(0, 0), (0, 1), (.5, .38), (1, 1), (1, 0)]],
    "N": [[(0, 0), (0, 1), (1, 0), (1, 1)]],
    "O": [_arc(.5, .5, .5, .5, 0, 360)],
    "P": [[(0, 0), (0, 1), (.62, 1)] + _arc(.62, .74, .38, .26, 90, -90) + [(0, .48)]],
    "Q": [_arc(.5, .5, .5, .5, 0, 360), [(.6, .3), (1, 0)]],
    "S": [_arc(.5, .75, .5, .25, 20, 270) + _arc(.5, .25, .5, .25, 90, -160)[1:]],
    "T": [[(0, 1), (1, 1)], [(.5, 1), (.5, 0)]],
    "U": [[(0, 1), (0, .3)] + _arc(.5, .3, .5, .3, 180, 360) + [(1, 1)]],
    "V": [[(0, 1), (.5, 0), (1, 1)]],
    "W": [[(0, 1), (.25, 0), (.5, .6), (.75, 0), (1, 1)]],
    "X": [[(0, 0), (1, 1)], [(0, 1), (1, 0)]],
    "Y": [[(0, 1), (.5, .5), (1, 1)], [(.5, .5), (.5, 0)]],
    "Z": [[(0, 1), (1, 1), (0, 0), (1, 0)]],
})


def _glyph(char, width, height, stroke):
    """One character as a polygon with its lower left corner at the origin, in metres."""
    ax, ay = width - stroke, height - stroke
    strokes = [LineString([(stroke / 2 + x * ax, stroke / 2 + y * ay) for x, y in points]) for points in GLYPHS[char]]
    shape = union_all([s.buffer(stroke / 2, cap_style="square", join_style="mitre", mitre_limit=2.0) for s in strokes])
    return shape.intersection(box(0, 0, width, height))                     # a mitred corner never leaves the box


def _numeral_scale(width_m):
    return min(1.0, max(NUMERAL_MIN_SCALE, width_m / NUMERAL_FULL_WIDTH_M))


def _designation(text, width_m, start):
    """Characters of a designator ("09L") in runway-local metres: u across the runway from its centre line, v away
    from the threshold, the letter first (nearer the threshold) and the number beyond it. Returns (polygon, top v)."""
    scale = _numeral_scale(width_m)
    height, char_w, gap = NUMERAL_HEIGHT_M * scale, NUMERAL_WIDTH_M * scale, NUMERAL_GAP_M * scale
    stroke = max(.8, NUMERAL_STROKE_M * scale)
    number, letter = text[:2], text[2:]
    pieces, v = [], start
    if letter:
        pieces.append(translate(_glyph(letter, char_w, height, stroke), -char_w / 2, v))
        v += height + LETTER_GAP_M * scale
    total = 2 * char_w + gap
    for i, char in enumerate(number):
        pieces.append(translate(_glyph(char, char_w, height, stroke), -total / 2 + i * (char_w + gap), v))
    return union_all(pieces), v + height


def _parse_designator(token):
    match = re.fullmatch(r"(\d{1,2})([LCR]?)", token.strip().upper())
    if not match or not 1 <= int(match.group(1)) <= 36:
        return None
    return int(match.group(1)), match.group(2)


def designators(ref, heading_start, heading_end):
    """("09L", "27R") for the runway ends (way start, way end) from a ref like "09L/27R" and the landing headings at
    those ends in degrees: each end takes the designator whose number x 10 is nearer its heading, so the order of
    the ref does not matter. None for a missing or single ref, or when no assignment is within 45 degrees."""
    parts = (ref or "").replace(";", "/").split("/")
    parsed = [_parse_designator(part) for part in parts]
    if len(parts) != 2 or None in parsed:
        return None
    first, second = parsed
    error = lambda d, heading: _angle_between(d[0] * 10.0, heading)
    if error(first, heading_start) + error(second, heading_end) > error(second, heading_start) + error(first, heading_end):
        first, second = second, first
    if max(error(first, heading_start), error(second, heading_end)) > MAX_HEADING_ERROR_DEG:
        return None
    return tuple(f"{n:02d}{letter}" for n, letter in (first, second))


def _table_row(rows, distance):
    return next((row for row in rows if distance >= row[0]), None)


def _rectangles(line, pieces, half_gap, width, runway_width, count=1, between=0.0, reference=None):
    """Stripes on both sides of the centre line: [(s from, s to)] along the line, `count` stripes per side `between`
    apart, the inner one `half_gap` from the line, or nearer when the `reference` stripe (default `width`) would pass
    2 m short of the runway edge. A stripe that would is left out."""
    limit = runway_width / 2 - 2.0
    inner = min(half_gap, limit - (reference or width))
    if inner < 1.5:
        return []
    out = []
    for s0, s1 in pieces:
        for sign in (1, -1):
            for i in range(count):
                start = inner + i * (width + between)
                if start + width <= limit + 1e-9:
                    out += _chord_stripe(line, sign * (start + width / 2), width, s0, s1)
    return out


def _displaced_marks(dline, width_m):
    """Transverse bar at the threshold (the end of `dline`, which runs from the runway end to the threshold) and
    arrows along the displaced stretch, heads towards the threshold."""
    length = dline.length
    bar = _piece(dline, length - TRANSVERSE_BAR_M, length)
    mark = [] if bar is None else [bar.buffer((width_m - 3.0) / 2, cap_style="flat")]
    tip = length - THRESHOLD_FIRST_M
    while tip - ARROW_LENGTH_M >= THRESHOLD_FIRST_M - 1e-6:
        tail = tip - ARROW_LENGTH_M
        origin, along = dline.interpolate(tail), _tangent(dline, tail)
        shaft = ARROW_LENGTH_M - ARROW_HEAD_LENGTH_M
        local = [box(-ARROW_SHAFT_M / 2, 0, ARROW_SHAFT_M / 2, shaft),
                 Polygon([(-ARROW_HEAD_M / 2, shaft), (ARROW_HEAD_M / 2, shaft), (0, ARROW_LENGTH_M)])]
        mark.extend(_frame_transform(g, (origin.x, origin.y), along) for g in local)
        tip -= ARROW_PITCH_M
    return mark


def _facing(line, at_start):
    """Unit direction a landing aircraft travels at an end of the runway line, read over the first or last HEADING_SPAN_M
    (or half the line), so that a small jog at the end node does not turn the designation."""
    span = min(HEADING_SPAN_M, line.length / 2)
    a, b = (line.interpolate(0.0), line.interpolate(span)) if at_start else (line.interpolate(line.length), line.interpolate(line.length - span))
    return _unit(b.x - a.x, b.y - a.y)


def _zone_stripes(a, b, width_m, line, anchor, sign, middle, gap, reference, runway_width, count=1, between=0.0):
    """Stripes between a and b m past the threshold at `anchor` (distance along the line, `sign` the way into the
    runway), none reaching past the middle of the runway."""
    s0, s1 = sorted((anchor + sign * a, anchor + sign * b))
    if (anchor + sign * b - middle) * sign > 0:
        return []
    return _rectangles(line, [(s0, s1)], gap / 2, width_m, runway_width, count, between, reference)


def _paved(tags):
    return tags.get("surface") in (None, *RUNWAY_COVER)


def _displacements(runways, config):
    """({way id: [first end, last end]}, ids of displaced-threshold ways drawn over a runway) for the runway ways
    [(id, line, width, tags)]. Each end is None or {"shift": m, "line": from the runway end to the threshold, or from
    the far end of a way that continues the runway to its joint, "source": text}. A way tagged
    `runway=displaced_threshold` lying along a runway end moves that runway's threshold by its length (and merges into
    the runway); one that continues a runway from its end leaves the end where it is, as the runway way stops at the
    threshold, and only gets its arrows. `airfield.displaced_thresholds_m` replaces both."""
    ends = {key: [None, None] for key, *_ in runways}
    consumed = set()
    mains = [r for r in runways if r[3].get("runway") != "displaced_threshold"]
    for key, line, width, tags in runways:
        if tags.get("runway") != "displaced_threshold":
            continue
        pair = [Point(line.coords[0]), Point(line.coords[-1])]
        for mkey, main, mwidth, _ in mains:
            reach = mwidth / 2 + 2.0
            near = [main.distance(p) <= reach for p in pair]
            if all(near):
                lo, hi = sorted(main.project(p) for p in pair)
                if lo <= 5.0 and hi < main.length / 2:
                    ends[mkey][0] = dict(shift=hi, line=substring(main, 0, hi), source=f"way {key} (runway=displaced_threshold)")
                elif hi >= main.length - 5.0 and lo > main.length / 2:
                    ends[mkey][1] = dict(shift=main.length - lo, line=substring(main, lo, main.length).reverse(),
                                         source=f"way {key} (runway=displaced_threshold)")
                else:
                    continue
                consumed.add(key)
                break
            for index, joint in enumerate((Point(main.coords[0]), Point(main.coords[-1]))):
                for q, other in ((pair[0], pair[1]), (pair[1], pair[0])):
                    if q.distance(joint) <= 3.0 and main.distance(other) > reach:
                        pts = list(line.coords)
                        oriented = LineString(pts if q is pair[1] else pts[::-1])
                        ends[mkey][index] = dict(shift=0.0, line=oriented, source=f"way {key} (runway=displaced_threshold)")
    by_id = {r[0]: r for r in runways}
    for key, pair in _configured_displacements(config).items():
        if key not in by_id:
            continue
        main = by_id[key][1]
        for index, metres in enumerate(pair):
            if metres >= DISPLACED_MIN_M and metres < main.length / 2:
                piece = _piece(main, 0, metres) if index == 0 else _piece(main, main.length - metres, main.length)
                if piece is not None:
                    ends[key][index] = dict(shift=metres, line=piece if index == 0 else piece.reverse(),
                                            source="airfield.displaced_thresholds_m")
                    continue
            ends[key][index] = None
    return ends, consumed


def _configured_displacements(config):
    """{way id: (metres at the first node, metres at the last node)} from `airfield.displaced_thresholds_m`, each value
    a pair of non-negative numbers; anything else is one error naming the key and the way."""
    table = config.get("displaced_thresholds_m")
    if table is None:
        return {}
    if not isinstance(table, dict):
        raise ValueError(f"airfield.displaced_thresholds_m must map way ids to [first end, last end] in metres, got {table!r}")
    out = {}
    for key, value in table.items():
        ok = (isinstance(value, (list, tuple)) and len(value) == 2 and
              all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) and v >= 0 for v in value))
        if not ok:
            raise ValueError(f"airfield.displaced_thresholds_m for way {key}: expected [metres at the first node, metres at "
                             f"the last node] as two non-negative numbers, got {value!r}")
        out[str(key)] = (float(value[0]), float(value[1]))
    return out


def _holding_paint(holding, nodes, to_metric, taxiways, runway_polygons, runway_lines):
    """Pattern A hold bars across the taxiway at each runway holding position node: solid lines on the side away from
    the nearest runway, dashed lines on the runway side."""
    pieces, used = [], []
    for node, tags in sorted(holding.items()):
        if tags.get("aeroway") != "holding_position" or tags.get("holding_position:type", "runway") != "runway" or node not in nodes:
            continue
        point = Point(to_metric(*nodes[node]))
        taxi = min(((line.distance(point), key, line, width) for key, line, width in taxiways), default=None)
        run = min(((line.distance(point), line) for line in runway_lines), key=lambda r: r[0], default=None)
        if taxi is None or run is None or taxi[0] > taxi[3] / 2 + 1.0 or run[0] > HOLD_RUNWAY_RANGE_M:
            continue
        line, width = taxi[2], taxi[3]
        tangent = _tangent(line, line.project(point))
        target = run[1].interpolate(run[1].project(point))
        toward = tangent if (target.x - point.x) * tangent[0] + (target.y - point.y) * tangent[1] >= 0 else (-tangent[0], -tangent[1])
        half = width / 2 + 1.0
        bars = []
        for index in range(4):
            offset = (index - 1.5) * 2 * HOLD_LINE_M
            if index < 2:
                bars.append(box(-half, offset - HOLD_LINE_M / 2, half, offset + HOLD_LINE_M / 2))
            else:
                x = -half
                while x < half:
                    bars.append(box(x, offset - HOLD_LINE_M / 2, min(x + HOLD_DASH_M, half), offset + HOLD_LINE_M / 2))
                    x += 2 * HOLD_DASH_M
        local = union_all(bars)
        placed = _frame_transform(local, (point.x, point.y), toward)    # v runs towards the runway
        clip = line.buffer(width / 2, cap_style="round", join_style="round")
        if runway_polygons:
            clip = clip.difference(union_all(runway_polygons))
        piece = placed.intersection(clip)
        if not piece.is_empty:
            pieces.append(piece)
            used.append(node)
    return pieces, used


def holding_positions(context):
    """{node id: tags} of the area's `aeroway=holding_position` nodes, read from the OSM extract (the area document
    keeps no node tags)."""
    return {node.get("id"): _tags(node) for node in read_extract(area_extract_path(context)).findall("node")
            if any(t.get("k") == "aeroway" and t.get("v") == "holding_position" for t in node.findall("tag"))}


def _heading(d):
    return math.degrees(math.atan2(d[1], d[0])) % 360.0


def _branch_dir(line, s, sign):
    a, b = line.interpolate(s), line.interpolate(min(line.length, max(0.0, s + sign * 3.0)))
    return _unit(b.x - a.x, b.y - a.y)


def _bends(line, s, sign, room):
    """Whether the line turns by more than CURVE_TEST_DEG within 40 m of s in the direction `sign`: a mapped curve."""
    far = min(room, 40.0)
    if far < 8.0:
        return False
    at = lambda d: line.interpolate(min(line.length, max(0.0, s + sign * d)))
    a, b, c, d = at(0.0), at(3.0), at(far - 3.0), at(far)
    return _angle_between(_heading((b.x - a.x, b.y - a.y)), _heading((d.x - c.x, d.y - c.y))) > CURVE_TEST_DEG


def _meeting(short, end, other):
    """Where a way that stops short of another (within its half width) would meet its centre line: the extension of
    the last segment, else the nearest point."""
    e = Point(short["line"].coords[0 if end == 0 else -1])
    d = _branch_dir(short["line"], 0.0 if end == 0 else short["line"].length, 1 if end == 0 else -1)
    s = other["line"].project(e)
    q = other["line"].interpolate(s)
    od = _tangent(other["line"], s)
    cross = d[0] * od[1] - d[1] * od[0]
    if abs(cross) > 1e-6:
        u = ((q.x - e.x) * od[1] - (q.y - e.y) * od[0]) / cross
        if 0.0 <= u <= other["width"] / 2 + 6.0:
            return (e.x + d[0] * u, e.y + d[1] * u)
    return (q.x, q.y)


def _junctions(lines):
    """[(point, [branch])] where the centre lines (dicts with line, width, kind, cover, key) cross, share a node or one
    ends on or just short of another's pavement. A branch is one way out of the junction: {line, key, kind, width,
    cover, anchor, d, room, curved}, `room` the straight length from the junction along the line."""
    found = []
    for i in range(len(lines)):
        for j in range(i + 1, len(lines)):
            a, b = lines[i], lines[j]
            if a["line"].distance(b["line"]) > (a["width"] + b["width"]) / 2 + 4.0:
                continue
            inter = a["line"].intersection(b["line"])
            if inter.geom_type in ("Point", "MultiPoint"):
                for p in getattr(inter, "geoms", [inter]):
                    found.append(((p.x, p.y), {i: None, j: None}))
            elif inter.is_empty:
                for short_i, other_i in ((i, j), (j, i)):
                    short, other = lines[short_i], lines[other_i]
                    for end in (0, 1):
                        e = Point(short["line"].coords[0 if end == 0 else -1])
                        if other["line"].distance(e) <= other["width"] / 2 + 3.0:
                            found.append((_meeting(short, end, other), {short_i: end, other_i: None}))
    clusters = []
    for point, who in sorted(found, key=lambda f: (round(f[0][0], 3), round(f[0][1], 3), sorted((i, -1 if m is None else m) for i, m in f[1].items()))):
        for cluster in clusters:
            if math.hypot(cluster[0][0] - point[0], cluster[0][1] - point[1]) <= JUNCTION_MERGE_M:
                for index, mode in who.items():
                    if cluster[1].get(index) is None:
                        cluster[1][index] = mode
                break
        else:
            clusters.append([point, dict(who)])
    out = []
    for point, who in clusters:
        here, branches = Point(point), []
        for index, mode in sorted(who.items()):
            ln = lines[index]
            line = ln["line"]
            base = dict(line=line, key=ln["key"], kind=ln["kind"], width=ln["width"], cover=ln["cover"])
            if mode is None:
                s = line.project(here)
                options = [(1, line.length - s)] if s < 1.0 else [(-1, s)] if s > line.length - 1.0 else [(1, line.length - s), (-1, s)]
                for sign, room in options:
                    branches.append(dict(base, anchor=point, d=_branch_dir(line, s, sign), room=room, curved=_bends(line, s, sign, room),
                                         s=s, sign=sign, gap=0.0))     # s, sign, gap: where the branch sits on its line (airfield_network.py)
            else:
                e = Point(line.coords[0 if mode == 0 else -1])
                sign, s = (1, 0.0) if mode == 0 else (-1, line.length)
                room = line.length + e.distance(here)
                branches.append(dict(base, anchor=(e.x, e.y), d=_branch_dir(line, s, sign), room=room, curved=_bends(line, s, sign, room),
                                     s=s, sign=sign, gap=e.distance(here)))
        if len(branches) >= 2:
            out.append((point, branches))
    return out


def _minor_arc(centre, start, end, step_deg=6.0):
    a0 = math.atan2(start[1] - centre[1], start[0] - centre[0])
    a1 = math.atan2(end[1] - centre[1], end[0] - centre[0])
    delta = (a1 - a0 + math.pi) % (2 * math.pi) - math.pi
    radius = math.hypot(start[0] - centre[0], start[1] - centre[1])
    step = 2 * math.acos(max(0.0, 1 - ARC_SAGITTA_M / radius)) if radius > ARC_SAGITTA_M else math.radians(step_deg)
    n = max(2, int(math.ceil(abs(delta) / min(step, math.radians(step_deg)))))        # chords no further than 3 cm from the arc
    return [(centre[0] + radius * math.cos(a0 + delta * k / n), centre[1] + radius * math.sin(a0 + delta * k / n)) for k in range(n + 1)]


def _taxiway_width(*branches):
    """The widest taxiway among the branches: a runway's width never sets the size of a curve."""
    return max(b["width"] for b in branches if b["kind"] == "taxiway")


def _wedge_fillets(junctions, config):
    """[(polygon, cover)] one per wedge of grass between two branches, bounded by the two pavement edges and an arc of
    the fillet radius tangent to both (analytic, so nothing outside the corner is ever filled)."""
    fixed = config.get("fillet_radius_m")
    out = []
    for point, branches in junctions:
        ordered = sorted(branches, key=lambda b: _heading(b["d"]))
        for k, bi in enumerate(ordered):
            bj = ordered[(k + 1) % len(ordered)]
            if bi is bj or not (bi["kind"] == "taxiway" or bj["kind"] == "taxiway"):
                continue
            theta = (_heading(bj["d"]) - _heading(bi["d"])) % 360.0
            if not FILLET_MIN_WEDGE_DEG <= theta <= FILLET_MAX_WEDGE_DEG:
                continue
            di, dj = bi["d"], bj["d"]
            pi = (bi["anchor"][0] - di[1] * bi["width"] / 2, bi["anchor"][1] + di[0] * bi["width"] / 2)    # left edge of i
            pj = (bj["anchor"][0] + dj[1] * bj["width"] / 2, bj["anchor"][1] - dj[0] * bj["width"] / 2)    # right edge of j
            det = dj[0] * di[1] - di[0] * dj[1]
            if abs(det) < 1e-9:
                continue
            qx, qy = pj[0] - pi[0], pj[1] - pi[1]
            s_i, s_j = (dj[0] * qy - dj[1] * qx) / det, (di[0] * qy - di[1] * qx) / det
            if s_i < -.5 or s_j < -.5:
                continue                                     # a branch that stops short of the other's edge
            v = (pi[0] + di[0] * s_i, pi[1] + di[1] * s_i)
            half = math.radians(theta / 2)
            radius = float(fixed) if fixed is not None else FILLET_FACTOR * _taxiway_width(bi, bj)
            radius = min(radius, .5 * (bi["room"] - max(s_i, 0.0)) * math.tan(half), .5 * (bj["room"] - max(s_j, 0.0)) * math.tan(half))
            if radius < FILLET_MIN_M:
                continue
            t = radius / math.tan(half)
            ti, tj = (v[0] + di[0] * t, v[1] + di[1] * t), (v[0] + dj[0] * t, v[1] + dj[1] * t)
            bis = _unit(di[0] + dj[0], di[1] + dj[1])
            centre = (v[0] + bis[0] * radius / math.sin(half), v[1] + bis[1] * radius / math.sin(half))
            polygon = Polygon([v, ti] + _minor_arc(centre, ti, tj)[1:-1] + [tj])
            if polygon.is_valid and polygon.area > 0:
                cover = (bi if bi["kind"] == "taxiway" else bj)["cover"]
                out.append((polygon, cover))
    return out


def _turn_arcs(junctions, config):
    """[(arc line, branch pair, junction point, deflection degrees)] for the centre-line turns the map leaves
    straight: one tangent arc per pair of branches that turns by more than the threshold, none for a branch that is
    already a mapped curve."""
    fixed = config.get("turn_radius_m")
    arcs = []
    lines = {b["key"]: b["line"] for _, branches in junctions for b in branches}
    for point, branches in junctions:
        for i, bi in enumerate(branches):
            for bj in branches[i + 1:]:
                if bi["curved"] or bj["curved"] or bi["key"] == bj["key"]:
                    continue
                runway = "runway" in (bi["kind"], bj["kind"])
                if bi["kind"] == bj["kind"] == "runway":
                    continue
                phi = (_heading(bj["d"]) - _heading(bi["d"])) % 360.0
                phi = min(phi, 360.0 - phi)
                deflection = 180.0 - phi
                if not (EXIT_MIN_DEFLECTION_DEG if runway else TURN_MIN_DEFLECTION_DEG) <= deflection <= TURN_MAX_DEFLECTION_DEG:
                    continue
                half = math.radians(phi / 2)
                radius = float(fixed) if fixed is not None else TURN_FACTOR * _taxiway_width(bi, bj)
                if runway and deflection < EXIT_ANGLE_DEG and fixed is None:
                    radius = float(config.get("exit_radius_m", EXIT_RADIUS_M))      # a high-speed exit turns off gently
                radius = min(radius, .5 * min(bi["room"], bj["room"]) * math.tan(half))
                if radius < TURN_MIN_M:
                    continue
                t = radius / math.tan(half)
                ti = (point[0] + bi["d"][0] * t, point[1] + bi["d"][1] * t)
                tj = (point[0] + bj["d"][0] * t, point[1] + bj["d"][1] * t)
                bis = _unit(bi["d"][0] + bj["d"][0], bi["d"][1] + bj["d"][1])
                centre = (point[0] + bis[0] * radius / math.sin(half), point[1] + bis[1] * radius / math.sin(half))
                arc = LineString(_minor_arc(centre, ti, tj))
                samples = [arc.interpolate(f, normalized=True) for f in (.25, .5, .75)]
                if any(all(ln.distance(p) < MAPPED_ARC_M for p in samples) for key, ln in lines.items()
                       if key not in (bi["key"], bj["key"])):
                    continue                                  # a third way already follows this curve: the map draws it
                arcs.append((arc, (bi, bj), point, deflection, t))
    return arcs


def _joined_cover(polygon, parcels, fallback):
    """The cover of the pavement a fillet joins: of the parcels [(cover, polygon)] it touches, the one whose parcels cover
    the larger area; `fallback` when it touches none (or two covers tie)."""
    reach = polygon.buffer(.3)
    area = {}
    for cover, parcel in parcels:
        if parcel.intersects(reach):
            area[cover] = area.get(cover, 0.0) + parcel.area
    if not area:
        return fallback
    best = max(area.values())
    leaders = [c for c, a in area.items() if a == best]
    return fallback if fallback in leaders else leaders[0]


def _pockets(pavement, anchors, reach, limit):
    """Holes of the pavement union no larger than `limit`, within `reach` of a junction point."""
    holes = []
    for polygon in getattr(pavement, "geoms", [pavement]):
        for ring in polygon.interiors:
            hole = Polygon(ring)
            if hole.area <= limit and any(hole.distance(Point(a)) <= reach for a in anchors):
                holes.append(hole)
    return holes


def airfield_surfaces(context, document, to_metric, holding=None, features=None):
    """[(feature id, properties, metric polygon, priority)] for the area's airfield; empty without `airfield`.
    `holding` is {node id: tags} for the area's `aeroway=holding_position` nodes (see holding_positions); `features` is
    [Feature] of airfield_features.py: with them (and `markings` on, `stands` not false) the stands get their paint, see
    airfield_stands.py."""
    config = context.config.get("airfield")
    if not config:
        return []
    nodes, ways, relations = document
    yellow_width = yellow_line_width(context, to_metric, config)
    white_width = white_line_width(context, to_metric, config)
    out, runway_shapes, taxiway_lines, taxiway_cover, taxilane_lines = [], [], [], {}, []
    for key, way in sorted(ways.items()):
        tags = _tags(way)
        kind = tags.get("aeroway")
        if kind not in ("runway", "taxiway", "apron", "taxilane"):
            continue
        url = f"https://www.openstreetmap.org/way/{key}"
        if kind == "apron":
            try:
                coords = _coordinates(way, nodes)
            except KeyError:
                continue
            if not coords or coords[0] != coords[-1] or len(coords) < 4:
                continue
            poly = _valid_area(Polygon([to_metric(x, y) for x, y in coords]))
            if poly is None:
                continue                                     # collinear or self-touching nodes enclose nothing
            cover = RUNWAY_COVER.get(tags.get("surface"), config.get("apron_cover", "concrete"))
            out.append((f"airfield-way-{key}", dict(cover=cover, materialStatus="Observed" if tags.get("surface") else "Estimated",
                        geometryStatus="Observed", sourceTag="aeroway=apron", sourceUrl=url), poly, PRIORITY["apron"]))
            continue
        line = _line(way, nodes, to_metric)
        if line is None:
            continue
        closed = kind == "runway" and line.coords[0] == line.coords[-1] and len(line.coords) >= 4
        width = length_m(tags.get("width"))
        wstatus = "Observed"
        if not width:
            width = float(config.get("taxiway_width_m", 18) if kind == "taxiway" else
                          config.get("taxilane_width_m", TAXILANE_WIDTH_M) if kind == "taxilane" else config.get("runway_width_m", 45))
            wstatus = "Estimated"
        cap = "flat" if kind == "runway" else "round"
        # A runway drawn as a closed way is an area: its ring is the surface, with no centre line to paint on.
        poly = _valid_area(Polygon(line)) if closed else line.buffer(width / 2, cap_style=cap, join_style="round")
        if poly is None:
            continue
        cover = RUNWAY_COVER.get(tags.get("surface"), config.get("apron_cover", "concrete") if kind == "taxilane" else "asphalt")
        out.append((f"airfield-way-{key}", dict(cover=cover, materialStatus="Observed" if tags.get("surface") else "Estimated",
                    geometryStatus=f"Derived (centre line buffered by {width:g} m, width {wstatus})", sourceTag=f"aeroway={kind}",
                    sourceUrl=url), poly, PRIORITY["taxiway" if kind == "taxilane" else kind]))
        if kind == "taxilane":
            taxilane_lines.append((key, line, width))          # paved and lined, but not part of the junction rules
            continue
        if closed:
            continue
        (runway_shapes if kind == "runway" else taxiway_lines).append((key, line, width, tags) if kind == "runway" else (key, line, width))
        if kind == "taxiway":
            taxiway_cover[key] = cover
    for key, relation in sorted(relations.items()):
        tags = _tags(relation)
        if tags.get("aeroway") != "apron" or tags.get("type") != "multipolygon":
            continue
        members = {m.get("ref") for m in relation.findall("member") if m.get("type") == "way"}
        rnodes, rways = nodes, ways
        if not members.issubset(ways):
            # Members outside the area's bounded extract: the whole relation, cached like land cover relations.
            from .geography_osm import OSM_API, _document
            path = context.fetch(f"osm-cover-relation-{key}.xml", f"{OSM_API}/relation/{key}/full")
            rnodes, rways, full = _document(path)
            relation = full[key]
        try:
            area = _area_from_relation(relation, rways, rnodes)
        except KeyError:
            area = None
        if area is None or area.is_empty:
            continue
        from shapely.ops import transform as _t
        poly = _t(lambda x, y, z=None: to_metric(x, y), area)
        cover = RUNWAY_COVER.get(tags.get("surface"), config.get("apron_cover", "concrete"))
        out.append((f"airfield-relation-{key}", dict(cover=cover, materialStatus="Observed" if tags.get("surface") else "Estimated",
                    geometryStatus="Observed", sourceTag="aeroway=apron", sourceUrl=f"https://www.openstreetmap.org/relation/{key}"),
                    poly, PRIORITY["apron"]))
    # Junctions of taxiways with each other and with runways (a displaced-threshold way is part of its runway).
    lines = [dict(line=ln, key=k, width=w, kind="taxiway", cover=taxiway_cover[k]) for k, ln, w in taxiway_lines]
    lines += [dict(line=ln, key=k, width=w, kind="runway", cover="asphalt") for k, ln, w, t in runway_shapes
              if t.get("runway") != "displaced_threshold"]
    junctions = _junctions(lines) if taxiway_lines else []
    pavement = union_all([row[2] for row in out] or [Polygon()])
    arcs = _turn_arcs(junctions, config)
    if config.get("fillets", True) and junctions and config.get("fillet_radius_m", 1) != 0:
        pieces = [(polygon, cover, False) for polygon, cover in _wedge_fillets(junctions, config)]
        for arc, (bi, bj), _, deflection, _ in arcs:        # a high-speed exit is paved along its lead-off curve
            if "runway" in (bi["kind"], bj["kind"]) and deflection < EXIT_ANGLE_DEG:
                taxi = bi if bi["kind"] == "taxiway" else bj
                pieces.append((arc.buffer(taxi["width"] / 2, cap_style="flat"), taxi["cover"], True))   # the taxiway's own widening
        grown = union_all([pavement] + [p for p, _, _ in pieces]) if pieces else pavement
        voids = union_all([Polygon(ring) for _, _, poly, _ in out for part in getattr(poly, "geoms", [poly]) for ring in part.interiors]
                          or [Polygon()])                  # the inner rings the map itself leaves unpaved (apron islands)
        reach = 2 * max(w for _, _, w in taxiway_lines)
        for hole in _pockets(grown, [pt for pt, _ in junctions], reach, float(config.get("pocket_max_m2", POCKET_MAX_M2))):
            if hole.intersection(voids).area > .5 * hole.area:
                continue                                   # mapped as not paved: only a gap between pavements is a pocket
            near = [b for pt, bs in junctions if hole.distance(Point(pt)) <= reach for b in bs if b["kind"] == "taxiway"]
            if near:
                pieces.append((hole, near[0]["cover"], False))
        # A fillet is the same pavement as what it joins: the cover with the larger area among the parcels it touches
        # (an apron beside an asphalt taxiway is concrete there), the branch cover only where it touches none.
        parcels = [(row[1].get("cover"), row[2]) for row in out if row[1].get("cover") in ("asphalt", "concrete")]
        pieces = [(polygon, cover if fixed else _joined_cover(polygon, parcels, cover)) for polygon, cover, fixed in pieces]
        by_cover = {}
        for polygon, cover in pieces:
            by_cover.setdefault(cover, []).append(polygon)
        rule = (f"curve of {config['fillet_radius_m']:g} m radius at taxiway junctions, from airfield.fillet_radius_m"
                if "fillet_radius_m" in config else
                f"curve of {FILLET_FACTOR:g} x the taxiway width at taxiway junctions, tangent to both edges; enclosed pockets of "
                f"at most {config.get('pocket_max_m2', POCKET_MAX_M2):g} m2 filled; a high-speed exit is paved along its lead-off arc")
        for cover, polygons in sorted(by_cover.items()):
            new_pavement = union_all(polygons).difference(pavement)
            parts = [g for g in getattr(new_pavement, "geoms", [new_pavement]) if g.geom_type == "Polygon" and g.area >= .5]
            if parts:
                out.append(("airfield-fillets" if cover == "asphalt" else f"airfield-fillets-{cover}",
                            dict(cover=cover, materialStatus="Estimated", geometryStatus=f"Estimated ({rule})", fillet=rule,
                                 sourceTag="aeroway=taxiway", sourceUrl="https://www.openstreetmap.org/"),
                            union_all(parts), PRIORITY["fillet"]))
    if config.get("markings"):
        status = "Derived (ICAO Annex 14 standard pattern on the mapped centre line)"

        def paint(suffix, rule, pieces, cover="marking", key=None, tag="aeroway=runway", url=None):
            pieces = [p for p in pieces if p is not None and not p.is_empty]
            if not pieces:
                return
            note = f"Derived ({rule})"
            out.append((f"airfield-way-{key}-{suffix}" if suffix else "airfield-" + key, dict(cover=cover, materialStatus=note,
                        geometryStatus=note, markingRule=rule, sourceTag=tag,
                        sourceUrl=url or f"https://www.openstreetmap.org/way/{key}"), union_all(pieces), PRIORITY[cover]))

        ends, consumed = _displacements(runway_shapes, config)
        out = [row for row in out if row[0] not in {f"airfield-way-{k}" for k in consumed}]
        for key, line, width, tags in runway_shapes:
            if tags.get("runway") == "displaced_threshold" or not _paved(tags):
                continue                                  # a displaced stretch carries the arrows of its runway; grass and dirt get no paint
            length = line.length
            shifts = [e["shift"] if e else 0.0 for e in ends[key]]
            threshold = [shifts[0], length - shifts[1]]
            usable = threshold[1] - threshold[0]          # between the thresholds
            if usable < MIN_PIECE_M:
                continue
            facing = [_facing(line, True), _facing(line, False)]
            headings = [math.degrees(math.atan2(d[0], d[1])) % 360.0 for d in facing]
            names = designators(tags.get("ref"), *headings)
            first = THRESHOLD_FIRST_M + THRESHOLD_LENGTH_M + DESIGNATOR_GAP_M
            designation, clear = [], [60.0, 60.0]
            if names:
                drawn = [_designation(names[end], width, first) for end in (0, 1)]
                if drawn[0][1] + drawn[1][1] + CENTRE_LINE_GAP_M <= usable:      # both fit between the thresholds with clearance
                    for end in (0, 1):
                        at = line.interpolate(threshold[end])
                        designation.append(_frame_transform(drawn[end][0], (at.x, at.y), facing[end]))
                        clear[end] = max(60.0, drawn[end][1] + CENTRE_LINE_GAP_M)
            white = _dashes(line, 30.0, 20.0, white_width, start=threshold[0] + clear[0], end=threshold[1] - clear[1])
            white += _offset_stripe(line, _edge_offset(width, white_width), white_width, 0, length)
            white += _offset_stripe(line, -_edge_offset(width, white_width), white_width, 0, length)
            if usable >= 2 * (THRESHOLD_FIRST_M + THRESHOLD_LENGTH_M):                    # the two sets of bars must not overlap
                white += _threshold(line, width, True, shifts[0], facing[0]) + _threshold(line, width, False, shifts[1], facing[1])
            paint("markings", "ICAO Annex 14 centre line, side stripes and threshold bars", white, key=key)
            if designation:
                paint("designators", f"ICAO Annex 14 5.2.2 runway designation from ref={tags.get('ref')}: {names[0]}/{names[1]}, "
                      f"{NUMERAL_HEIGHT_M * _numeral_scale(width):g} m characters", designation, key=key)
            middle = (threshold[0] + threshold[1]) / 2
            aiming, zones = [], []
            for end in (0, 1):
                landing = length - shifts[end]
                sign = 1 if end == 0 else -1
                row = _table_row(AIMING_POINT_TABLE, landing)
                if row is None or landing < MARKING_MIN_LENGTH_M:
                    continue
                _, begin, size, aim_width, aim_gap = row
                where = dict(line=line, anchor=threshold[end], sign=sign, middle=middle, gap=aim_gap, reference=aim_width,
                             runway_width=width)
                aiming += _zone_stripes(begin, begin + size, aim_width, **where)
                for k, count in enumerate(_table_row(TDZ_PAIRS, landing)[1], 1):
                    a, b = k * TDZ_SPACING_M, k * TDZ_SPACING_M + TDZ_LENGTH_M
                    if a < begin + size + TDZ_KEEP_CLEAR_M and b > begin - TDZ_KEEP_CLEAR_M:
                        continue                      # on or beside the aiming point
                    zones += _zone_stripes(a, b, TDZ_WIDTH_M, count=count, between=TDZ_BETWEEN_M, **where)
            paint("aiming-point", "ICAO Annex 14 5.2.5 aiming point, table by landing distance (AIMING_POINT_TABLE)", aiming, key=key)
            paint("touchdown-zone", "ICAO Annex 14 5.2.6 touchdown zone groups of stripes at 150 m (TDZ_PAIRS)", zones, key=key)
            displaced = []
            for info in ends[key]:
                if info:
                    displaced += _displaced_marks(info["line"], width)
                    if not info["shift"]:             # a way that continues the runway: it has no stripes of its own
                        dl = info["line"]
                        displaced += _offset_stripe(dl, _edge_offset(width, white_width), white_width, 0, dl.length)
                        displaced += _offset_stripe(dl, -_edge_offset(width, white_width), white_width, 0, dl.length)
            sources = ", ".join(e["source"] for e in ends[key] if e)
            paint("displaced-threshold", f"ICAO Annex 14 5.2.4 displaced threshold bar and arrows from {sources}", displaced, key=key)
        white = union_all([row[2] for row in out if row[1].get("cover") == "marking"] or [Polygon()])
        runway_polys = [ln.buffer(w / 2, cap_style="flat") for _, ln, w, t in runway_shapes if t.get("runway") != "displaced_threshold"]
        cuts = {}                                         # where an arc leads onto a runway the straight line stops at its edge
        for arc, (bi, bj), point, _, tangent in arcs:
            for b, other in ((bi, bj), (bj, bi)):
                if b["kind"] == "taxiway" and other["kind"] == "runway":
                    cuts.setdefault(b["key"], []).append(union_all(runway_polys))      # the whole runway, however oblique the taxiway
                    # The arc replaces the straight line from the junction to its tangent point on the taxiway.
                    reach = LineString([point, (point[0] + b["d"][0] * tangent, point[1] + b["d"][1] * tangent)])
                    cuts[b["key"]].append(reach.buffer(yellow_width, cap_style="flat"))
        yellow = []
        for key, line, _ in taxiway_lines:
            band = line.buffer(yellow_width / 2, cap_style="flat")
            yellow.append(band.difference(union_all(cuts[key])) if key in cuts else band)
        if yellow:
            out.append(("airfield-taxiway-markings", dict(cover="marking_yellow", materialStatus=status, geometryStatus=status,
                        sourceTag="aeroway=taxiway", sourceUrl="https://www.openstreetmap.org/"),
                        union_all(yellow).difference(white), PRIORITY["marking_yellow"]))
        if arcs:
            on_pavement = union_all([row[2] for row in out if row[1].get("cover") in ("asphalt", "concrete")]).buffer(.05)
            drawn = union_all([arc.buffer(yellow_width / 2, cap_style="flat") for arc, *_ in arcs]).intersection(on_pavement).difference(white)
            note = ("Derived (tangent turn arcs of the yellow centre line at junctions where the map draws none: radius "
                    + (f"{config['turn_radius_m']:g} m from airfield.turn_radius_m" if "turn_radius_m" in config else
                       f"{TURN_FACTOR:g} x the taxiway width, shortened to half the straight length")
                    + "; to or from a runway the lead-on and lead-off arcs become tangent to the runway centre line and the "
                      "straight line stops at the runway edge)")
            if not drawn.is_empty:
                out.append(("airfield-taxiway-turn-arcs", dict(cover="marking_yellow", materialStatus=note, geometryStatus=note,
                            markingRule="ICAO Annex 14 5.2.8 taxiway centre line curves", sourceTag="aeroway=taxiway",
                            sourceUrl="https://www.openstreetmap.org/"), drawn, PRIORITY["marking_yellow"]))
        mains = [(k, ln, w, t) for k, ln, w, t in runway_shapes if t.get("runway") != "displaced_threshold"]
        bars, used = _holding_paint(holding or {}, nodes, to_metric, taxiway_lines,
                                    [ln.buffer(w / 2, cap_style="flat") for _, ln, w, _ in mains], [ln for _, ln, _, _ in mains])
        if bars:
            note = "Derived (ICAO Annex 14 5.2.10 runway holding position, pattern A, lines widened to 0.3 m)"
            out.append(("airfield-holding-positions", dict(cover="marking_yellow", materialStatus=note, geometryStatus=note,
                        markingRule="ICAO Annex 14 5.2.10 pattern A", holdingPositions=len(used),
                        sourceTag="aeroway=holding_position", sourceUrl="https://www.openstreetmap.org/"),
                        union_all(bars), PRIORITY["marking_yellow"]))
        apron_paint = _apron_paint(out, taxilane_lines, taxiway_lines, features, config, yellow_width, white)
        out.extend(apron_paint)
        border = _paint_borders(out, config)
        if border:
            out.append(border)
    return out


def _paint_borders(out, config):
    """The row of dark borders under the yellow paint: PAINT_BORDER_M (`airfield.paint_border_m`, 0 for none) each side
    of every yellow line, number and bar, only where the pavement under it is concrete, since real aprons outline yellow
    on light concrete with black and yellow on asphalt needs none. Cut by the yellow and white paint on top at the
    cover step, so it shows as an edge."""
    width = float(config.get("paint_border_m", PAINT_BORDER_M))
    yellow = [row[2] for row in out if row[1].get("cover") == "marking_yellow"]
    pavements = [row for row in out if row[1].get("cover") in ("asphalt", "concrete")]
    concrete = []
    for row in pavements:                      # the concrete that shows: what no pavement of a higher priority covers
        if row[1].get("cover") == "concrete":
            above = [other[2] for other in pavements if other[3] < row[3]]
            concrete.append(row[2].difference(union_all(above)) if above else row[2])
    if width <= 0 or not yellow or not concrete:
        return None
    ring = union_all(yellow).buffer(width, join_style="mitre", mitre_limit=2.0).intersection(union_all(concrete).buffer(0.05))
    if ring.is_empty:
        return None
    note = (f"Derived ({width:g} m dark border each side of yellow airfield paint on concrete, as on real aprons; none on "
            "asphalt)")
    return ("airfield-paint-borders", dict(cover="marking_dark", materialStatus=note, geometryStatus=note,
            markingRule="black outline of yellow paint on light pavement", sourceTag="aeroway",
            sourceUrl="https://www.openstreetmap.org/"), ring, PRIORITY["marking_dark"])


def _apron_paint(out, taxilane_lines, taxiway_lines, features, config, yellow_width, white):
    """Paint of the apron: the yellow centre lines of `aeroway=taxilane` ways (`airfield-taxilane-markings`) and, with
    stand features and `stands` not false, each stand's lead-in line and stop bar (`airfield-stand-lead-ins`) and number
    (`airfield-stand-numbers`), all clipped to the pavement and never over white paint."""
    pavement = union_all([row[2] for row in out if row[1].get("cover") in ("asphalt", "concrete")] or [Polygon()])
    keep = lambda shape: shape.intersection(pavement.buffer(.05)).difference(white)       # noqa: E731
    rows = []
    if taxilane_lines:
        lines = union_all([line.buffer(yellow_width / 2, cap_style="flat") for _, line, _ in taxilane_lines])
        note = "Derived (yellow centre line of the mapped taxilane, 2 texels wide)"
        painted = keep(lines)
        if not painted.is_empty:
            rows.append(("airfield-taxilane-markings", dict(cover="marking_yellow", materialStatus=note, geometryStatus=note,
                         markingRule="ICAO Annex 14 5.2.8 taxilane centre line", sourceTag="aeroway=taxilane",
                         sourceUrl="https://www.openstreetmap.org/"), painted, PRIORITY["marking_yellow"]))
    if features is not None and config.get("stands", True):
        from .airfield_stands import NUMBER_HEIGHT_M, config_number, derive_stands, stand_paint

        taxi = [(line, width) for _, line, width in (*taxiway_lines, *taxilane_lines)]
        stands, _ = derive_stands([f for f in features if f.role == "stand"], taxi,
                                  [f.geometry for f in features if f.role == "terminal"], config,
                                  [f.geometry for f in features if f.role == "apron" and f.geometry.geom_type in {"Polygon", "MultiPolygon"}])
        leads, numbers, skipped = stand_paint(stands, yellow_width, pavement, config)
        if leads:
            note = ("Derived (yellow lead-in line and stop bar of each mapped stand, `aeroway=parking_position`: the mapped "
                    "way, else the straight run from the nearest taxi centre line)")
            painted = union_all([p for p in leads if not p.is_empty] or [Polygon()]).difference(white)
            if not painted.is_empty:
                rows.append(("airfield-stand-lead-ins", dict(cover="marking_yellow", materialStatus=note, geometryStatus=note,
                             markingRule="stand lead-in line and stop bar", stands=len(stands), sourceTag="aeroway=parking_position",
                             sourceUrl="https://www.openstreetmap.org/"), painted, PRIORITY["marking_yellow"]))
        if numbers:
            note = (f"Derived (stand number from `ref`, {config_number(config, 'stand_number_height_m', NUMBER_HEIGHT_M, 2.0, 20.0):g} m characters in the stroke font, "
                    "beside the lead-in line where it leaves the taxi line)")
            painted = union_all(numbers).difference(white)
            if not painted.is_empty:
                rows.append(("airfield-stand-numbers", dict(cover="marking_yellow", materialStatus=note, geometryStatus=note,
                             markingRule="stand number", numbers=len(numbers), skipped=dict(skipped),
                             sourceTag="aeroway=parking_position", sourceUrl="https://www.openstreetmap.org/"),
                             painted, PRIORITY["marking_yellow"]))
    return rows
