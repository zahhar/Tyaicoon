# SPDX-License-Identifier: GPL-3.0-or-later
"""What an ordinary building is when nothing is known about it: the city's `defaults` block.

The block is the top-level `defaults` object of the fabric file (`building_fabric_file`). Every key is optional, and
a block that is absent or leaves a key out gives the value below, which is only a starting point that fits one kind of
town. The same block is read by the buildings stage (the height guess and the metres per storey), by the fabric rules
(the fallback family, the default roof and roof finish, chimneys) and by the city massing level, so a city states what
its ordinary building looks like once.
"""

import json
import math

# The roof an archetype gets when nothing maps one and no rule or variant names one. A shopfront is a small
# commercial building with a flat roof, a rendered block has a flat roof with a parapet, and every family not listed
# here is flat as well.
DEFAULT_ROOFS = {
    "timber": "gabled",
    "brick": "gabled",
    "plaster": "hipped",
    "service": "shed",
    "shopfront": "flat",
    "rendered": "flat",
}
STOREY_HEIGHT_M = 3.2
# A building without a mapped height or storeys is as tall as the footprint suggests: the first step whose
# `below_m2` is above the footprint gives the height, and the last step has no bound. The method is what the scene
# says about the guess.
HEIGHT_GUESS = (
    (28, 3.2, "Garage or small-footprint massing rule"),
    (115, 6.4, "Small-footprint massing rule"),
    (430, 9.6, "Medium-footprint massing rule"),
    (None, 12.8, "Large-footprint massing rule"),
)
CITY_GUESS_METHOD = "City default height guess (defaults.height_guess in the fabric file)"
# A brick or plaster building is flat from this height and in these contexts (a block of flats or a market hall is not
# a house): the one exception to the roof of a family.
FLAT_ROOF_FROM_M = 21
FLAT_ROOF_CONTEXTS = ("estate", "market", "office")
ROOF_FINISHES = ("tile", "metal", "felt")
KEYS = {
    "family",
    "variant",
    "roof",
    "roof_finish",
    "flat_roof_from_m",
    "flat_roof_contexts",
    "chimneys",
    "storey_height_m",
    "height_guess",
}
STEP_KEYS = {"below_m2", "height_m"}


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _by_family(value, where, key, valid, what):
    """`value` is one name for every family but the canopy, or an object that names some families."""
    from .building_fabric import FAMILIES

    if isinstance(value, str):
        names = {family: value for family in FAMILIES if family != "canopy"}
    elif isinstance(value, dict) and value:
        if bad := next((name for name in value if name not in FAMILIES), None):
            raise ValueError(
                f"{where}: {key} names {bad!r}, which is not a family. Known: {', '.join(FAMILIES)}"
            )
        names = dict(value)
    else:
        raise ValueError(f"{where}: {key} must be a {what} or an object of {what}s by family")
    for name in names.values():
        if name not in valid:
            raise ValueError(f"{where}: {key} has unknown {what} {name!r}. Known: {', '.join(sorted(valid))}")
    return names


class Defaults:
    """The parsed `defaults` block. `declared` is False when the city wrote nothing: every value is then the built-in
    one and nothing is added to the scene."""

    def __init__(self, block=None, source="fabric profile"):
        where = f"{source} defaults"
        block = {} if block is None else block
        if not isinstance(block, dict) or (bad := set(block) - KEYS):
            raise ValueError(
                f"{where}: expected an object with {', '.join(sorted(KEYS))}"
                + (f", not {sorted(bad)[0]!r}" if isinstance(block, dict) else "")
            )
        self.declared = bool(block)
        self.family = self.variant = None
        self.roofs, self.roof_finishes = {}, {}
        self.flat_from_m, self.flat_contexts = FLAT_ROOF_FROM_M, FLAT_ROOF_CONTEXTS
        self.chimneys, self.storey_declared, self.storey_height_m = True, False, STOREY_HEIGHT_M
        self.height_guess = HEIGHT_GUESS
        if not block:
            return
        if "family" in block and "variant" in block:
            raise ValueError(f"{where}: give one of family and variant, not both")
        from .building_fabric import FAMILIES  # the fabric module imports this one: read it only when parsing
        from .osm_attributes import ROOF_SHAPES

        self.family = block.get("family")
        if self.family is not None and self.family not in FAMILIES:
            raise ValueError(f"{where}: unknown family {self.family!r}. Known: {', '.join(FAMILIES)}")
        self.variant = block.get("variant")
        if self.variant is not None and (not isinstance(self.variant, str) or not self.variant):
            raise ValueError(f"{where}: variant must be the name of a variant of the profile")
        if "roof" in block:
            self.roofs = _by_family(block["roof"], where, "roof", set(ROOF_SHAPES.values()), "roof")
        if "roof_finish" in block:
            self.roof_finishes = _by_family(
                block["roof_finish"], where, "roof_finish", set(ROOF_FINISHES), "roof finish"
            )
        if "flat_roof_from_m" in block:
            self.flat_from_m = block["flat_roof_from_m"]
            if self.flat_from_m is not None and (not _number(self.flat_from_m) or self.flat_from_m <= 0):
                raise ValueError(f"{where}: flat_roof_from_m must be a height in metres, or null for never")
        if "flat_roof_contexts" in block:
            names = block["flat_roof_contexts"]
            if not isinstance(names, list) or not all(isinstance(n, str) and n for n in names):
                raise ValueError(f"{where}: flat_roof_contexts must be a list of context names")
            self.flat_contexts = tuple(names)
        self.chimneys = block.get("chimneys", True)
        if not isinstance(self.chimneys, bool):
            raise ValueError(f"{where}: chimneys must be true or false")
        self.storey_declared = "storey_height_m" in block
        self.storey_height_m = block.get("storey_height_m", STOREY_HEIGHT_M)
        if not _number(self.storey_height_m) or not 1.5 <= self.storey_height_m <= 10:
            raise ValueError(f"{where}: storey_height_m must be a number from 1.5 to 10 metres")
        if "height_guess" in block:
            self.height_guess = self._guess(block["height_guess"], where)

    @staticmethod
    def _guess(steps, where):
        if not isinstance(steps, list) or not steps:
            raise ValueError(f"{where}: height_guess must be a list of steps")
        parsed, last = [], 0
        for index, step in enumerate(steps):
            final = index == len(steps) - 1
            if not isinstance(step, dict) or set(step) - STEP_KEYS or not _number(step.get("height_m")):
                raise ValueError(
                    f"{where}: height_guess step {index + 1} needs height_m and, but for the last step, below_m2"
                )
            if step["height_m"] <= 0:
                raise ValueError(f"{where}: height_guess step {index + 1} needs a height above zero")
            if final != ("below_m2" not in step):
                raise ValueError(
                    f"{where}: height_guess step {index + 1} "
                    + (
                        "is the last and must have no below_m2"
                        if final
                        else "needs below_m2: only the last step has none"
                    )
                )
            bound = step.get("below_m2")
            if not final and (not _number(bound) or bound <= last):
                raise ValueError(
                    f"{where}: height_guess below_m2 must be numbers that grow, from step {index + 1}"
                )
            last = bound if bound is not None else last
            parsed.append((bound, step["height_m"], CITY_GUESS_METHOD))
        return tuple(parsed)

    def roof_of(self, family):
        """The roof a family gets when nothing else names one: the city's, else the built-in one."""
        return self.roofs.get(family) or DEFAULT_ROOFS.get(family, "flat")

    def flat_roof(self, family, height_m, context):
        """Whether a family that is pitched by default is flat for this building: brick and plaster from
        `flat_roof_from_m` and in the `flat_roof_contexts`."""
        return family in {"brick", "plaster"} and (
            (self.flat_from_m is not None and height_m >= self.flat_from_m) or context in self.flat_contexts
        )

    def guess(self, area_m2):
        """(height_m, method) of a building with no mapped height or storeys."""
        for bound, height, method in self.height_guess:
            if bound is None or area_m2 < bound:
                return height, method
        raise AssertionError("the last step has no bound")

    @property
    def storey_text(self):
        return f"{self.storey_height_m:g}"


BUILTIN = Defaults()


def load(context):
    """The defaults of the area's or city's fabric file. Nothing is read, and the built-in values stand, when the
    configuration names no file or the file has no `defaults`. Variant names are checked by the fabric profile."""
    path = context.config.get("building_fabric_file")
    if not path:
        return BUILTIN
    document = json.loads(context.reference(path).read_text())
    if not isinstance(document, dict) or "defaults" not in document:
        return BUILTIN
    return Defaults(document["defaults"], str(path))


def estimated_height(area, defaults=None):
    """Height and evidence for a footprint without mapped height or storeys."""
    return (defaults or BUILTIN).guess(area)
