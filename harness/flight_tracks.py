# SPDX-License-Identifier: GPL-3.0-or-later
"""Infer runway movements from one aircraft's time-ordered position reports.

Coordinates are local metres relative to the selected runway threshold.
A positive along coordinate follows the runway's true heading and a positive
cross coordinate lies to its right. Heights are relative to the threshold.
"""

import math

from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon

MAX_GAP_S = 120
MAX_HEADING_ERROR = 25
MAX_HEIGHT_M = 650
LOW_HEIGHT_M = 100
MIN_CHANGE_M = 60
MAX_APPROACH_M = 8000
MAX_CROSS_M = 650
EVENT_WINDOW_S = 180
DEDUP_S = 90
HELICOPTER_TYPES = frozenset(
    "R22 R44 R66 H120 H125 H130 H135 H145 H160 H175 H225 EC20 EC25 EC30 EC35 EC45 "
    "EC55 EC75 EC85 AS32 AS50 AS55 AS65 B06 B407 B412 B429 B505 B212 B206 S76 S92 "
    "A109 A119 A139 A169 A189 AW09 AW10 AW39 AW69 AW89 MD52 MD60 MD90 MI8 MI2 MI1 "
    "KA26 KA32 BK17 B105 S61 NH90 MI26 H2T".split()
)


def _text(value):
    return value.strip().upper() if isinstance(value, str) else ""


def _helicopter(p):
    description = _text(p.get("description") or p.get("desc"))
    return (
        _text(p.get("category")) == "A7"
        or _text(p.get("type")) in HELICOPTER_TYPES
        or description == "H2T"
        or any(word in description for word in ("HELICOPTER", "ROTORCRAFT", "GYROPLANE", "EUROCOPTER"))
    )


def _number(value):
    try:
        value = float(value)
        return value if math.isfinite(value) else None
    except (ValueError, TypeError):
        return None


def _value(record, field):
    value = record.get(field)
    return value.get("value") if isinstance(value, dict) else value


def _angle(a, b):
    return abs((a - b + 180) % 360 - 180)


def _project(lon, lat, origin, heading):
    east = (lon - origin[0]) * metres_per_degree_lon((lat + origin[1]) / 2)
    north = (lat - origin[1]) * METRES_PER_DEGREE_LAT
    angle = math.radians(heading)
    return east * math.sin(angle) + north * math.cos(angle), east * math.cos(angle) - north * math.sin(angle)


def _bearing(a, b):
    east = (b["lon"] - a["lon"]) * metres_per_degree_lon((a["lat"] + b["lat"]) / 2)
    north = (b["lat"] - a["lat"]) * METRES_PER_DEGREE_LAT
    return math.degrees(math.atan2(east, north)) % 360


def _points(points):
    out = []
    for p in points:
        if not isinstance(p, dict):
            continue
        if _helicopter(p):
            return []
        t, lat, lon = (_number(p.get(k)) for k in ("timestamp", "lat", "lon"))
        if t is None or lat is None or lon is None or abs(lat) > 90 or abs(lon) > 180:
            continue
        out.append(
            dict(
                timestamp=t,
                lat=lat,
                lon=lon,
                altitude_m=_number(p.get("altitude_m")),
                ground=p.get("ground") is True,
                track=_number(p.get("track")),
                callsign=p.get("callsign"),
                type=p.get("type"),
                category=_text(p.get("category")),
                description=_text(p.get("description") or p.get("desc")),
            )
        )
    # Prefer ground evidence, then a usable altitude and track. Stable tie
    # breakers keep results independent of archive order.
    out.sort(
        key=lambda p: (
            p["timestamp"],
            not p["ground"],
            p["altitude_m"] is None,
            p["track"] is None,
            p["lat"],
            p["lon"],
            repr(p),
        )
    )
    out = [p for i, p in enumerate(out) if i == 0 or p["timestamp"] != out[i - 1]["timestamp"]]
    # Some feeds omit track. Infer it only from a moving pair in the same segment.
    for i, p in enumerate(out):
        if p is None or p["track"] is not None:
            continue
        for j in (i + 1, i - 1):
            if not 0 <= j < len(out) or out[j] is None:
                continue
            a, b = (p, out[j]) if j > i else (out[j], p)
            dt = b["timestamp"] - a["timestamp"]
            if not 0 < dt <= MAX_GAP_S:
                continue
            distance = math.hypot(
                (b["lon"] - a["lon"]) * metres_per_degree_lon(p["lat"]),
                (b["lat"] - a["lat"]) * METRES_PER_DEGREE_LAT,
            )
            if distance >= 20:
                p["track"] = _bearing(a, b)
                break
    return out


def _ends(airport):
    airport_elevation = _number(_value(airport, "elevation_m"))
    for runway in airport.get("runways", []):
        ends = runway.get("ends", [])
        if len(ends) != 2:
            continue
        for index, end in enumerate(ends):
            origin = _value(end, "threshold")
            other = _value(ends[1 - index], "threshold")
            heading = _number(_value(end, "true_heading_deg"))
            name = _value(end, "designator")
            elevation = _number(_value(end, "elevation_m"))
            if elevation is None:
                elevation = airport_elevation
            if (
                not isinstance(origin, (list, tuple))
                or not isinstance(other, (list, tuple))
                or len(origin) != 2
                or len(other) != 2
                or heading is None
                or not name
                or elevation is None
            ):
                continue
            try:
                origin = [float(v) for v in origin]
                other = [float(v) for v in other]
                if not all(math.isfinite(v) for v in origin + other):
                    continue
                length, _ = _project(*other, origin, heading)
            except (TypeError, ValueError):
                continue
            if length >= 300:
                yield str(name), origin, heading, elevation, length


def runway_ends(airport):
    """Return usable runway ends with threshold, true heading, elevation and length."""
    return [
        dict(runway=name, threshold=origin, true_heading_deg=heading, elevation_m=elevation, length_m=length)
        for name, origin, heading, elevation, length in _ends(airport)
    ]


def _segments(points, origin, heading, elevation, length):
    segment = []
    for p in points:
        q = None
        if p is not None and not _helicopter(p):
            along, cross = _project(p["lon"], p["lat"], origin, heading)
            agl = 0.0 if p["ground"] else (None if p["altitude_m"] is None else p["altitude_m"] - elevation)
            aligned = p["track"] is not None and _angle(p["track"], heading) <= MAX_HEADING_ERROR
            # Ground reports often have no meaningful heading while turning.
            # Standard-pressure altitude can read below the surveyed field.
            # Keep the approach connected to a later ground report, but never
            # use a strongly negative altitude on its own as contact evidence.
            if (
                agl is not None
                and -120 <= agl <= MAX_HEIGHT_M
                and -MAX_APPROACH_M <= along <= length + MAX_APPROACH_M
                and abs(cross) <= min(MAX_CROSS_M, 150 + 0.04 * abs(along))
                and (aligned or p["ground"])
            ):
                q = dict(p, along=along, cross=cross, agl=max(0, agl), pressure_low=agl < -30)
        if q is None or (segment and not 0 < q["timestamp"] - segment[-1]["timestamp"] <= MAX_GAP_S):
            if segment:
                yield segment
                segment = []
        if q is not None:
            segment.append(q)
    if segment:
        yield segment


def _path(points):
    return [[round(p[k] / 10) * 10 for k in ("along", "cross", "agl")] for p in points]


def _eligible_low(p, length):
    return (
        not p["pressure_low"]
        and abs(p["cross"]) <= 90
        and p["agl"] <= LOW_HEIGHT_M
        and -100 <= p["along"] <= length + 100
    )


def _contact(segment, i, length, direction):
    """Require contact or a near-zero report without a conflicting vertical reversal.

    A shallow missed approach can pass directly over the threshold. A report at
    25 m alone cannot establish contact. Search both sides for an actual ground
    report before treating an airborne low point as contact.
    """
    low = segment[i]
    if low["ground"]:
        return True
    for step in (-1, 1):
        for j in range(i + step, len(segment) if step > 0 else -1, step):
            p = segment[j]
            if abs(p["timestamp"] - low["timestamp"]) > 60:
                break
            if p["ground"] and -100 <= p["along"] <= length + 100:
                # The ground report gives a better event time than this airborne report.
                return False
    if low["agl"] > 12:
        return False
    # Without a ground report, a descent followed by a climb is ambiguous.
    # Reject both halves of a possible missed approach.
    for step in (-1, 1):
        for j in range(i + step, len(segment) if step > 0 else -1, step):
            p = segment[j]
            if abs(p["timestamp"] - low["timestamp"]) > 60:
                break
            if p["agl"] > low["agl"] + 40 and (
                (direction == "arrival" and step > 0) or (direction == "departure" and step < 0)
            ):
                return False
    return True


def _extended_path(segment, i, direction):
    step = -1 if direction == "arrival" else 1
    j = i
    while 0 <= j + step < len(segment):
        here, nxt = segment[j], segment[j + step]
        if (
            abs(nxt["timestamp"] - segment[i]["timestamp"]) > EVENT_WINDOW_S
            or nxt["agl"] < here["agl"] - 40
            or (here["along"] - nxt["along"] if step < 0 else nxt["along"] - here["along"]) < -50
        ):
            break
        j += step
    return segment[j : i + 1] if step < 0 else segment[i : j + 1]


def _candidates(segment, runway, length, heading):
    for i, low in enumerate(segment):
        if not _eligible_low(low, length):
            continue
        for direction in ("arrival", "departure"):
            if not _contact(segment, i, length, direction):
                continue
            indices = range(i - 1, -1, -1) if direction == "arrival" else range(i + 1, len(segment))
            for j in indices:
                high = segment[j]
                dt = abs(high["timestamp"] - low["timestamp"])
                if dt > EVENT_WINDOW_S:
                    break
                progress = (
                    low["along"] - high["along"] if direction == "arrival" else high["along"] - low["along"]
                )
                outside = high["along"] < -150 if direction == "arrival" else high["along"] > length + 150
                if high["agl"] - low["agl"] < MIN_CHANGE_M or progress < 300 or not outside:
                    continue
                part = segment[min(i, j) : max(i, j) + 1]
                # Choose the first low runway point on arrival and the last on departure.
                # This keeps a long taxi or wait on the runway from generating more events.
                before_low = part[:-1] if direction == "arrival" else part[1:]
                if any(
                    _eligible_low(p, length) and _contact(segment, k, length, direction)
                    for k, p in enumerate(before_low, start=(min(i, j) if direction == "arrival" else i + 1))
                ):
                    continue
                heights = [p["agl"] for p in part]
                if any(
                    (b - a if direction == "arrival" else a - b) > 40 for a, b in zip(heights, heights[1:])
                ):
                    continue
                score = (
                    abs(low["cross"])
                    + (abs(low["along"]) if direction == "arrival" else abs(low["along"] - length)) * 0.05
                )
                score += _angle(high["track"], heading) if high["track"] is not None else 0
                yield (
                    dict(
                        timestamp=low["timestamp"],
                        direction=direction,
                        runway=runway,
                        callsign=low["callsign"] or high["callsign"],
                        type=low["type"] or high["type"],
                        path=_path(_extended_path(segment, i, direction)),
                    ),
                    score,
                )
                break


def detect_movements(airport, points):
    """Return inferred movements for one aircraft, in chronological order.

    Missing elevations, unusable runway ends, long gaps and unaligned tracks
    cannot establish a movement. A low report on or very near the runway and
    a height change on the aligned approach or departure are required. The
    timestamp is the best low report, not a measured touchdown time. Paths
    contain quantized [along, right cross, height above threshold] metres.
    """
    points = _points(points)
    candidates = []
    for name, origin, heading, elevation, length in _ends(airport):
        for segment in _segments(points, origin, heading, elevation, length):
            candidates.extend(_candidates(segment, name, length, heading))
    # Prefer the nearest centre line for parallel runways and one report per movement.
    accepted = []
    for event, score in sorted(
        candidates, key=lambda item: (item[1], item[0]["timestamp"], item[0]["runway"])
    ):
        if any(
            e["direction"] == event["direction"] and abs(e["timestamp"] - event["timestamp"]) <= DEDUP_S
            for e in accepted
        ):
            continue
        accepted.append(event)
    return sorted(accepted, key=lambda e: (e["timestamp"], e["direction"], e["runway"]))
