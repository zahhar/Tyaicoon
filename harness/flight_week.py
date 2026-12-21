# SPDX-License-Identifier: GPL-3.0-or-later
"""Build and independently check a representative local-time week of movements.

Input rows contain date, minute, direction, runway, airline, type and callsign.
Dates are local ISO dates. Output replaces date with weekday (Monday = 0).
Reference counts include every observed date, including dates with zero flights.
"""

import hashlib
import json
import math
import re
from collections import Counter, defaultdict
from datetime import date
from statistics import median
from typing import NamedTuple

FIELDS = ("minute", "direction", "runway", "airline", "type", "callsign")
MIX_FIELDS = ("airline", "type", "runway")


def _date(value):
    parsed = date.fromisoformat(value)
    if parsed.isoformat() != value:
        raise ValueError("Expected an ISO local date")
    return parsed


def _inputs(movements, days, coverage=None):
    dates = list(days)
    if len(set(dates)) != len(dates) or not dates:
        raise ValueError("Expected unique observed dates")
    weekdays = {d: _date(d).weekday() for d in dates}
    if coverage is None:
        coverage = {d: set(range(24)) for d in dates}
    else:
        if set(coverage) - set(dates):
            raise ValueError("Coverage date outside observed days")
        coverage = {d: set(coverage.get(d, ())) for d in dates}
        if any(type(h) is not int or not 0 <= h < 24 for hours in coverage.values() for h in hours):
            raise ValueError("Invalid coverage hour")
    rows = []
    for row in movements:
        if row["date"] not in weekdays:
            raise ValueError("Movement date outside observed days")
        _validate(row)
        if row["minute"] // 60 not in coverage[row["date"]]:
            raise ValueError("Movement outside observed hours")
        rows.append((weekdays[row["date"]], row))
    return weekdays, rows, coverage


def _label(value):
    return isinstance(value, str) and 0 < len(value) <= 100 and value == value.strip() and value.isprintable()


def _mix_value(row, field):
    # Keep a board label distinct from an ICAO code in the carrier distribution.
    if field == "airline" and not row["airline"] and row.get("airline_name"):
        return "name:" + row["airline_name"]
    return row[field]


def _validate(row):
    if type(row["minute"]) is not int or not 0 <= row["minute"] < 1440:
        raise ValueError("Invalid local minute")
    if row["direction"] not in ("arrival", "departure"):
        raise ValueError("Invalid direction")
    if row["runway"] is not None and (not isinstance(row["runway"], str) or not row["runway"]):
        raise ValueError("Invalid runway")
    if any(row[k] is not None and not isinstance(row[k], str) for k in ("airline", "type", "callsign")):
        raise ValueError("Invalid movement identity")
    if row.get("flight_number") is not None and not _label(row["flight_number"]):
        raise ValueError("Invalid service number")
    if row.get("airline_name") is not None and not _label(row["airline_name"]):
        raise ValueError("Invalid airline label")
    if row.get("other_iata") is not None:
        if not isinstance(row["other_iata"], str) or not re.fullmatch(r"[A-Z]{3}", row["other_iata"]):
            raise ValueError("Invalid other airport IATA code")


def _slot(w, minute, direction):
    return f"{w}/{minute // 60:02d}/{direction}"


def _hour(w, minute):
    return f"{w}/{minute // 60:02d}"


def _rounded(value):
    return math.floor(value + 0.5)


def _mix(counter):
    return [[key, counter[key]] for key in sorted(counter, key=lambda x: (x is not None, x or ""))]


def _service(row):
    return row["callsign"] or row.get("flight_number")


def _boundary_times(rows):
    """Recognise a single daily service straddling a local hour boundary."""
    services = defaultdict(list)
    for w, row in rows:
        if service := _service(row):
            services[w, row["direction"], service].append(row)
    times = {}
    for key, group in services.items():
        minutes = [r["minute"] for r in group]
        first, last = min(minutes), max(minutes)
        if first // 60 == last // 60 or last - first > 24:
            continue
        if len({r["date"] for r in group}) == len(group):
            times[key] = (_rounded(median(minutes)), last // 60)
    return times


def _target(med, slot, boundary):
    # At exactly n + 0.5 both integers are equally close. If a service
    # crosses the hour, break that tie towards the count at its median time.
    if med % 1 and boundary[slot] < 0:
        return math.floor(med)
    return _rounded(med)


def _boundary_balance(rows, times):
    balance = Counter()
    for w, row in rows:
        direction = row["direction"]
        crossing = times.get((w, direction, _service(row)))
        if crossing and row["minute"] // 60 != crossing[0] // 60:
            minute = crossing[0]
            balance[_slot(w, row["minute"], direction)] -= 1
            balance[_slot(w, minute, direction)] += 1
    return balance


def reference_profile(movements, days, coverage=None):
    """Count directly from history. Mix entries are [value or null, count] pairs."""
    dates, rows, coverage = _inputs(movements, days, coverage)
    boundary = _boundary_balance(rows, _boundary_times(rows))
    counts, hourly = Counter(), Counter()
    mix = defaultdict(lambda: {k: Counter() for k in MIX_FIELDS})
    for w, row in rows:
        counts[row["date"], row["minute"] // 60, row["direction"]] += 1
        hourly[row["date"], row["minute"] // 60] += 1
        for scope in (
            f"day:{w}",
            f"hour:{_hour(w, row['minute'])}",
            f"slot:{_slot(w, row['minute'], row['direction'])}",
        ):
            for field in MIX_FIELDS:
                mix[scope][field][_mix_value(row, field)] += 1

    slots, hours, weekdays = {}, {}, {}
    for w in range(7):
        observed = sorted(d for d, day in dates.items() if day == w and coverage[d])
        weekdays[str(w)] = {"days": len(observed), **{k: _mix(mix[f"day:{w}"][k]) for k in MIX_FIELDS}}
        if not observed:
            continue
        for h in range(24):
            observed_hour = [d for d in observed if h in coverage[d]]
            if not observed_hour:
                continue
            hour = f"{w}/{h:02d}"
            med = median(hourly[d, h] for d in observed_hour)
            hours[hour] = {
                "median": med,
                "days": len(observed_hour),
                "count": 0,
                **{k: _mix(mix[f"hour:{hour}"][k]) for k in MIX_FIELDS},
            }
            for direction in ("arrival", "departure"):
                slot = f"{hour}/{direction}"
                med = median(counts[d, h, direction] for d in observed_hour)
                slots[slot] = {
                    "median": med,
                    "days": len(observed_hour),
                    "count": _target(med, slot, boundary),
                    **{k: _mix(mix[f"slot:{slot}"][k]) for k in MIX_FIELDS},
                }
                hours[hour]["count"] += slots[slot]["count"]
    return {"slots": slots, "hours": hours, "weekdays": weekdays}


def _tie(row):
    data = json.dumps(row, sort_keys=True, ensure_ascii=True, separators=(",", ":"))
    return hashlib.sha256(data.encode()).hexdigest()


class _Candidate(NamedTuple):
    minute: int
    derived: bool
    priority: int
    observations: list


def _candidates(rows, w, times, used):
    """Match the nth occurrence of a service on each date within this directional hour."""
    daily = defaultdict(Counter)
    groups = defaultdict(list)
    # Sorting by minute then a stable tie break also handles two real instances
    # of one service on the same day. No private identity is reconstructed.
    ordered = sorted(((r, _tie(r)) for r in rows), key=lambda item: (item[0]["minute"], item[1]))
    for row, tie in ordered:
        public = _service(row)
        identity = (
            ("service", public)
            if public
            else (
                "anonymous",
                row["minute"],
                _mix_value(row, "airline"),
                row["type"],
                row["runway"],
                row.get("other_iata"),
                row.get("other_airport"),
            )
        )
        counts = daily[row["date"]]
        groups[identity, counts[identity]].append((row, tie))
        counts[identity] += 1
    for group in groups.values():
        minute = _rounded(median(r["minute"] for r, _ in group))
        row = group[0][0]
        key = (w, row["direction"], _service(row))
        priority = 0
        derived = any(r["minute"] != minute for r, _ in group)
        if key in times:
            representative, last_hour = times[key]
            # Fill the current hour from services that cannot be used later.
            # Defer a flexible service when possible. Repeat it only if the
            # independent hourly counts leave no unused choice.
            if key in used:
                priority = 3
            elif minute // 60 < last_hour:
                priority = 1 if representative // 60 == minute // 60 else 2
            if representative // 60 == minute // 60:
                minute = representative
            derived = True
        # Keep all observed combinations available for mix balancing. Selecting
        # any one removes this occurrence on all dates from the candidate pool.
        yield _Candidate(minute, derived, priority, group)


def typical_week(movements, days, coverage=None):
    """Sample real rows without replacement, balancing slot and weekday mixes."""
    dates, rows, coverage = _inputs(movements, days, coverage)
    times = _boundary_times(rows)
    boundary = _boundary_balance(rows, times)
    by_day, by_slot = defaultdict(list), defaultdict(list)
    for w, row in rows:
        by_day[w].append(row)
        by_slot[_slot(w, row["minute"], row["direction"])].append(row)
    result = []
    for w in range(7):
        if not by_day[w]:
            continue
        day_mix = {k: Counter(_mix_value(r, k) for r in by_day[w]) for k in MIX_FIELDS}
        selected = {k: Counter() for k in MIX_FIELDS}
        selected_count = 0
        chosen = []
        used = set()
        for hour in range(24):
            observed = [d for d in dates if dates[d] == w and hour in coverage[d]]
            if not observed:
                continue
            for direction in ("arrival", "departure"):
                slot = f"{w}/{hour:02d}/{direction}"
                pool = by_slot[slot]
                per_date = Counter(r["date"] for r in pool)
                target = _target(median(per_date[d] for d in observed), slot, boundary)
                if not target:
                    continue
                groups = list(_candidates(pool, w, times, used))
                slot_mix = {k: Counter(_mix_value(r, k) for r in pool) for k in MIX_FIELDS}
                local = {k: Counter() for k in MIX_FIELDS}
                chosen_minutes = Counter()
                for n in range(target):

                    def score(candidate):
                        i, row, tie = candidate
                        value = 0.0
                        for field in MIX_FIELDS:
                            v = _mix_value(row, field)
                            local_goal = (n + 1) * slot_mix[field][v] / len(pool)
                            day_goal = (selected_count + 1) * day_mix[field][v] / len(by_day[w])
                            value += (local_goal - local[field][v]) + (day_goal - selected[field][v])
                        minute = groups[i].minute
                        return (
                            groups[i].priority,
                            -value,
                            chosen_minutes[minute],
                            chosen_minutes[minute - 1] + chosen_minutes[minute + 1],
                            abs(minute - row["minute"]),
                            tie,
                        )

                    i, row, _ = min(
                        ((i, r, tie) for i, g in enumerate(groups) for r, tie in g.observations), key=score
                    )
                    group = groups.pop(i)
                    used.add((w, direction, _service(row)))
                    chosen.append((row, group.minute, group.derived))
                    chosen_minutes[group.minute] += 1
                    for field in MIX_FIELDS:
                        local[field][_mix_value(row, field)] += 1
                        selected[field][_mix_value(row, field)] += 1
                    selected_count += 1
        for row, minute, derived in chosen:
            result.append(
                {
                    "weekday": w,
                    **{
                        k: row[k]
                        for k in (*FIELDS, "flight_number", "other_airport", "airline_name", "other_iata")
                        if k in row
                    },
                    "minute": minute,
                    **({"status": {"minute": "Derived"}} if derived else {}),
                }
            )
    # Independent medians can demand three hourly movements from two
    # once-daily services. Keep the flow but never assert a second flight
    # of the same identity. Prefer the observation in its representative hour.
    represented = set()
    for flight in result:
        key = (flight["weekday"], flight["direction"], _service(flight))
        if key in times and flight["minute"] // 60 == times[key][0] // 60:
            represented.add(key)
    for flight in result:
        key = (flight["weekday"], flight["direction"], _service(flight))
        if key not in times:
            continue
        representative = times[key][0]
        if flight["minute"] // 60 != representative // 60 and key in represented:
            flight["unassigned_service"] = True
            for field in ("callsign", "flight_number", "other_airport", "other_iata"):
                if field in flight:
                    flight[field] = None
    return sorted(result, key=lambda r: (r["weekday"], r["minute"], r["direction"], _tie(r)))


def _distance(actual, expected):
    total = sum(expected.values())
    observed = sum(actual.values())
    if not total or not observed:
        return 0.0 if total == observed else 1.0
    return 0.5 * sum(abs(actual[k] / observed - expected[k] / total) for k in actual.keys() | expected.keys())


def _minimum_distance(expected, size):
    """Best attainable total variation for an integer number of flights."""
    total = sum(expected.values())
    if not total or not size:
        return 0.0 if total == size else 1.0
    quotas = {k: v * size / total for k, v in expected.items()}
    apportioned = Counter({k: math.floor(v) for k, v in quotas.items()})
    remainder = size - sum(apportioned.values())
    order = sorted(quotas, key=lambda k: (-(quotas[k] - apportioned[k]), k is not None, k or ""))
    for k in order[:remainder]:
        apportioned[k] += 1
    return _distance(apportioned, expected)


def check_week(flights, reference, *, absolute=1, relative=0.2, mix=0.2, exact=False):
    """Compare counts and weekday mix using total variation distance.

    Exact mode requires exact directional and hourly counts. Proportions
    tolerate rounding and the constraints of selecting real combinations.
    """
    if (
        not all(map(math.isfinite, (absolute, relative, mix)))
        or absolute < 0
        or relative < 0
        or not 0 <= mix <= 1
    ):
        raise ValueError("Invalid tolerance")
    if not reference.get("slots") or not any(s["count"] for s in reference["slots"].values()):
        return ["Empty reference profile"]
    errors = []
    slots, hours = Counter(), Counter()
    weekdays = defaultdict(lambda: {k: Counter() for k in MIX_FIELDS})
    support = {
        slot: {field: {value for value, _ in data[field]} for field in MIX_FIELDS}
        for slot, data in reference["slots"].items()
    }
    for i, row in enumerate(flights):
        try:
            _validate(row)
            w = row["weekday"]
            if type(w) is not int or not 0 <= w <= 6 or not reference["weekdays"][str(w)]["days"]:
                raise ValueError("Invalid or unobserved weekday")
            slot, hour = _slot(w, row["minute"], row["direction"]), _hour(w, row["minute"])
            if slot not in reference["slots"] or hour not in reference["hours"]:
                raise ValueError("Unobserved hour")
            for field in MIX_FIELDS:
                if _mix_value(row, field) not in support[slot][field]:
                    errors.append(f"flight {i}: {field} distance check failed (unseen value in {slot})")
            slots[slot] += 1
            hours[hour] += 1
            for field in MIX_FIELDS:
                weekdays[w][field][_mix_value(row, field)] += 1
        except (KeyError, TypeError, ValueError) as error:
            errors.append(f"flight {i}: {error}")
    for label, actual in (("slots", slots), ("hours", hours)):
        expected = reference[label]
        for key in sorted(set(expected) | set(actual)):
            target = expected.get(key, {}).get("count", 0)
            delta = abs(actual[key] - target)
            if delta and (exact or (delta > absolute and delta > relative * target)):
                errors.append(f"{label} {key}: {actual[key]} vs {target}")
    for w, day in reference["weekdays"].items():
        if not day["days"]:
            continue
        target_size = sum(s["count"] for k, s in reference["slots"].items() if k.startswith(f"{w}/"))
        # Very small weekday samples cannot represent a distribution. We
        # still check counts and the observed support of every selected row.
        for field in MIX_FIELDS:
            if target_size < max(10, 2 * len(day[field])) and mix > 0:
                continue
            actual = weekdays[int(w)][field]
            expected = Counter(dict(day[field]))
            distance = _distance(actual, expected)
            limit = mix
            if exact and target_size:
                limit = min(mix, _minimum_distance(expected, target_size) + 0.05 + 2 / target_size)
            if distance > limit + 1e-12:
                errors.append(f"weekday {w} {field} distance {distance:.3f} > {limit:.3f}")
    return errors
