"""Numbers in OpenStreetMap tag values."""
import math
import re

FOOT_M = 0.3048
_LENGTH = re.compile(r"\s*(\d+(?:\.\d+)?)\s*(m|ft|')?\s*")


def length_m(value):
    """Metres from an OSM length tag such as height or width: a bare number ("12", "12.5"), metres with or without a
    space ("12 m", "12m") or feet ("40 ft", "40'"). Of a list ("12;15") the first value counts. Anything else
    (other units, words, a negative or non-finite number) gives None; callers apply their own plausible range."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
    else:
        match = _LENGTH.fullmatch(str(value).split(";")[0])
        if not match:
            return None
        number = float(match[1]) * (FOOT_M if match[2] in ("ft", "'") else 1)
    return number if math.isfinite(number) and number >= 0 else None
