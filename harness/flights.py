# SPDX-License-Identifier: GPL-3.0-or-later
"""Compile local, offline movement samples and an independent count reference."""

import json
import math
import re
import shutil
from collections import Counter, defaultdict
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from statistics import median
from zoneinfo import ZoneInfo

from . import flight_archive
from .context import ROOT, area, digest, write_json
from .flight_history import observations
from .flight_tracks import runway_ends
from .flight_week import _label, check_week, reference_profile, typical_week

VERSION = 1
PRIVACY_MINIMUM = 3
ARCHIVE = "https://www.adsb.lol/docs/open-data/historical/"
LICENCE = "https://opendatacommons.org/licenses/odbl/1-0/"
CREDIT = "Contains information from adsb.lol and contributors, adapted under ODbL 1.0."


def dates(first, last):
    if last < first:
        raise ValueError("The end date must be on or after the start date.")
    return [first + timedelta(days=n) for n in range((last - first).days + 1)]


def local_window(first, last, zone):
    """Cover inclusive local civil dates, allowing for 23/25 hour days and UTC midnight."""
    start = datetime.combine(first, time.min, zone).astimezone(UTC)
    stop = datetime.combine(last + timedelta(days=1), time.min, zone).astimezone(UTC)
    return dates(start.date(), (stop - timedelta(seconds=1)).date()), start.timestamp(), stop.timestamp()


def _clean(events, zone):
    rows = []
    calls, operators = defaultdict(set), Counter()
    for event in events:
        local = datetime.fromtimestamp(event["timestamp"], zone)
        call = event["callsign"]
        day = local.date().isoformat()
        if call:
            calls[call].add(day)
            operators[call[:3]] += 1
        rows.append(
            dict(
                date=day,
                minute=local.hour * 60 + local.minute,
                direction=event["direction"],
                runway=event["runway"],
                callsign=call,
                type=event["type"],
            )
        )
    for row in rows:
        call = row["callsign"]
        # Never publish a rare call, even a plausible airline call, or invent an operator.
        row["airline"] = call[:3] if call and operators[call[:3]] >= PRIVACY_MINIMUM else None
        if not call or len(calls[call]) < PRIVACY_MINIMUM:
            row["callsign"] = None
    return rows


def path_profiles(events):
    """One vote per movement per 500 m station, aggregated across at least three movements."""
    bins = defaultdict(lambda: defaultdict(list))
    for event in events:
        track = defaultdict(list)
        for along, cross, agl in event["path"]:
            track[round(along / 500) * 500].append((cross, agl))
        group = bins[event["runway"], event["direction"]]
        for station, samples in track.items():
            group[station].append(tuple(map(median, zip(*samples))))
    profiles = []
    for (runway, direction), group in sorted(bins.items()):
        samples = []
        for station, votes in sorted(group.items()):
            if len(votes) >= PRIVACY_MINIMUM:
                cross, agl = map(median, zip(*votes))
                samples.append([station, round(cross), round(agl), len(votes)])
        if len(samples) >= 2:
            profiles.append(dict(runway=runway, direction=direction, samples=samples))
    return profiles


def _shares(rows, key):
    groups = defaultdict(Counter)
    for row in rows:
        if row["runway"] is not None:
            groups[key(row)][row["runway"]] += 1
    return {
        period: {end: round(n / counts.total(), 6) for end, n in sorted(counts.items())}
        for period, counts in sorted(groups.items())
    }


def _summary(rows):
    counts = Counter(row["direction"] for row in rows)
    return dict(
        movements=len(rows),
        arrivals=counts["arrival"],
        departures=counts["departure"],
        unknown_types=sum(not row["type"] for row in rows),
        unknown_airlines=sum(not row["airline"] for row in rows),
    )


def _hourly(flights, profile):
    cells = Counter((r["weekday"], r["minute"] // 60, r["direction"]) for r in flights)
    return [
        dict(
            weekday=w,
            days=info["days"],
            arrivals=[cells[w, h, "arrival"] for h in range(24)] if info["days"] else None,
            departures=[cells[w, h, "departure"] for h in range(24)] if info["days"] else None,
        )
        for w in range(7)
        for info in [profile["weekdays"][str(w)]]
    ]


def _fields(mode):
    source = "adsb.lol readsb traces" if mode == "tracks" else "dated local table"

    def field(status, evidence=source):
        return dict(status=status, source=evidence)

    return dict(
        weekday=field("Derived", "local calendar"),
        minute=field("Observed"),
        direction=field("Derived" if mode == "tracks" else "Observed"),
        runway=field("Derived", "track alignment and airports.json thresholds")
        if mode == "tracks"
        else field("missing", None),
        callsign=field("Observed") if mode == "tracks" else field("missing", None),
        airline=field("Derived", "screened callsign prefix") if mode == "tracks" else field("Observed"),
        type=field("Observed"),
        origin=field("Observed"),
        destination=field("Observed"),
        flight_number=field("missing", None) if mode == "tracks" else field("Observed"),
        traffic_class=field("Estimated", "operator screening"),
        aggregates=field("Derived"),
        paths=field("Derived", "median of aligned low tracks")
        if mode == "tracks"
        else field("missing", None),
    )


def compile_week(rows, days, metadata, sources, paths, coverage=None):
    """Build the reference first. No sampled row is used in the reference."""
    for key in ("airline_name", "other_iata"):
        if any(row.get(key) is not None for row in rows):
            metadata["fields"][key] = dict(status="Observed", source="dated local table")
    reference = reference_profile(rows, days, coverage=coverage)
    flights = typical_week(rows, days, coverage=coverage)
    public_operators = set(metadata.get("public_callsign_operators", ()))
    for flight in flights:
        # Sampling can compare a screened identity in memory. Publication
        # requires separate evidence that the operator runs public services.
        if (
            metadata["mode"] == "tracks"
            and flight["callsign"]
            and flight["callsign"][:3] not in public_operators
        ):
            flight["callsign"] = None
        other = flight.pop("other_airport", None)
        flight.setdefault("flight_number", None)
        flight["origin"], flight["destination"] = (
            (other, metadata["airport"]) if flight["direction"] == "arrival" else (metadata["airport"], other)
        )
        flight["traffic_class"] = (
            "operator" if flight["airline"] else "general aviation" if metadata["mode"] == "tracks" else None
        )
        # Omit values covered by the shared field map. Null always means missing.
        missing = {
            key: "missing"
            for key, value in flight.items()
            if value is None and key in metadata["fields"] and metadata["fields"][key]["status"] != "missing"
        }
        if missing:
            flight.setdefault("status", {}).update(missing)
    hours = metadata["local_hours"]
    reference["hours"] = {k: v for k, v in reference["hours"].items() if int(k.split("/")[1]) in hours}
    reference["slots"] = {k: v for k, v in reference["slots"].items() if int(k.split("/")[1]) in hours}
    daily = {day: _summary([r for r in rows if r["date"] == day]) for day in days}
    result = dict(
        **metadata,
        sources=sources,
        flights=flights,
        totals=_summary(flights),
        history=dict(totals=_summary(rows), daily=daily),
        hourly=_hourly(flights, reference),
        runway_shares_monthly=_shares(rows, lambda r: r["date"][:7]),
        runway_shares_hourly=_shares(
            rows, lambda r: f"{date.fromisoformat(r['date']).weekday()}/{r['minute'] // 60:02}"
        ),
        paths=paths,
    )
    for day in result["hourly"]:
        if day["days"]:
            for h in range(24):
                if f"{day['weekday']}/{h:02d}" in reference["hours"]:
                    continue
                day["arrivals"][h] = day["departures"][h] = None
    return result, dict(**metadata, sources=sources, **reference)


def _read_table(path, airport, days, zone):
    """Dated, reviewed facts only. Never match marketing numbers to transponder calls."""
    data = json.loads(path.read_text())
    mode = data["mode"]
    if (
        data["version"] != 1
        or data["airport"] != airport
        or data["timeZone"] != zone.key
        or mode not in ("scheduled", "reported")
    ):
        raise ValueError("Table version, airport, time zone or mode does not match.")
    source = {key: data["source"][key] for key in ("url", "date", "license", "attribution")}
    if not all(isinstance(v, str) and v.strip() for v in source.values()) or not source["url"].startswith(
        "https://"
    ):
        raise ValueError("A dated table needs an HTTPS source, licence and attribution.")
    date.fromisoformat(source["date"])
    available = set(data["days"])
    hours = data.get("local_hours", list(range(24)))
    if not hours or any(type(h) is not int or not 0 <= h < 24 for h in hours):
        raise ValueError("Invalid local coverage hours.")
    hours = sorted(set(hours))
    rows = []
    for row in data["flights"]:
        if row["date"] not in available:
            raise ValueError("Flight outside declared coverage.")
        if row["date"] not in days:
            continue
        if type(row["minute"]) is not int or row["minute"] // 60 not in hours:
            raise ValueError("Flight outside declared local hours.")
        item = {key: row[key] for key in ("date", "minute", "direction")}
        for key, pattern in (
            ("airline", "[A-Z]{3}"),
            ("type", "[A-Z][A-Z0-9]{1,3}"),
            ("other_airport", "[A-Z]{4}"),
            ("flight_number", "[A-Z0-9]{2,3}[0-9]{1,4}[A-Z]?"),
        ):
            value = row.get(key)
            if value is not None and (not isinstance(value, str) or not re.fullmatch(pattern, value)):
                raise ValueError(f"Invalid table field {key}")
            item[key] = value
        label = row.get("airline_name")
        if label is not None:
            if not _label(label):
                raise ValueError("Invalid table field airline_name")
            item["airline_name"] = label
        iata = row.get("other_iata")
        if iata is not None:
            if not isinstance(iata, str) or not re.fullmatch(r"[A-Z]{3}", iata):
                raise ValueError("Invalid table field other_iata")
            item["other_iata"] = iata
        rows.append(dict(**item, callsign=None, runway=None))
    return rows, sorted(available.intersection(days)), mode, [dict(**source, sha256=digest(path))], hours


def _check(args):
    week = json.loads(args.week.read_text())
    reference = json.loads((args.reference or args.week.with_name("flights-reference.json")).read_text())
    for key in (
        "version",
        "airport",
        "timeZone",
        "from",
        "to",
        "mode",
        "inventory_sha256",
        "sources",
        "local_hours",
    ):
        if week[key] != reference[key] or week["version"] != VERSION:
            raise ValueError(f"Reference mismatch for {key}")
    if args.require_week and (len(reference["hours"]) != 168 or week["coverage"] != "sampled"):
        raise ValueError("Incomplete coverage for a whole week.")
    if any(
        row["minute"] // 60 not in reference["local_hours"]
        for row in week["flights"]
        if type(row.get("minute")) is int
    ):
        raise ValueError("Flight outside reference hours.")
    if not week["history"]["totals"]["movements"] or not any(
        r["days"] for r in reference["weekdays"].values()
    ):
        raise ValueError("No observed movements to check.")
    if not all(math.isfinite(v) for v in (args.relative, args.mix)):
        raise ValueError("Expected finite tolerances.")
    errors = check_week(
        week["flights"],
        reference,
        absolute=args.absolute,
        relative=args.relative,
        mix=args.mix,
        exact=args.exact,
    )
    if errors:
        raise ValueError("Flight profile mismatch\n" + "\n".join(errors))
    print(f"Matched {len(reference['hours'])} reference hours ({week['mode']}).")
    unassigned = sum(bool(r.get("unassigned_service")) for r in week["flights"])
    if unassigned:
        print(f"Hourly targets required {unassigned} movements without a distinct service identity.")
    # The median of hourly sums and the sum of directional medians can differ.
    # Report the former independently, even when every directional target passes.
    counts = Counter(f"{r['weekday']}/{r['minute'] // 60:02d}" for r in week["flights"])
    deltas = [abs(counts[k] - h["median"]) for k, h in reference["hours"].items()]
    print(
        f"Compared with raw hourly medians: {sum(d > 0 for d in deltas)}/{len(deltas)} differ, "
        f"{sum(d > 1 for d in deltas)} by more than one, maximum {max(deltas, default=0):g}."
    )


def command(args):
    if args.command == "check-flights":
        return _check(args)
    config = area(args.city)
    zone_name = args.time_zone or next(
        (config[k]["timeZone"] for k in ("clock", "daylight") if config.get(k, {}).get("timeZone")), None
    )
    if not zone_name:
        raise ValueError("Specify --time-zone with an IANA zone.")
    zone = ZoneInfo(zone_name)
    last = args.end
    first = args.start or last - timedelta(days=55)
    local_days = [d.isoformat() for d in dates(first, last)]
    utc_days, start, stop = local_window(first, last, zone)
    inventory = args.airports or ROOT / "generated" / config["id"] / "airports.json"
    code = args.airport.upper()
    airports = [a for a in json.loads(inventory.read_text())["airports"] if a["icao"]["value"] == code]
    if len(airports) != 1:
        raise ValueError(f"Expected one airport with ICAO {code} in {inventory}")
    airport = airports[0]
    paths = []
    coverage = None
    hours = list(range(24))
    if any(not re.fullmatch(r"[A-Z]{3}", code) for code in args.public_operator):
        raise ValueError("Expected a three-letter public operator designator.")
    if args.table:
        if args.public_operator:
            raise ValueError("--public-operator applies to tracks only.")
        rows, covered, mode, sources, hours = _read_table(args.table, code, local_days, zone)
    else:
        if not args.cache:
            raise ValueError("Specify an external --cache for adsb.lol.")
        if not runway_ends(airport) or not airport["reference_point"]["value"]:
            raise ValueError(
                "Need a reference point, thresholds, headings and elevations for track inference."
            )
        if args.plan or args.fetch:
            plans = [flight_archive.plan(day, args.cache) for day in utc_days]
            for plan in plans:
                print(f"{plan['date']} UTC  {plan['bytes']:,} bytes  {plan['url']}", flush=True)
            print(f"Total archive size {sum(p['bytes'] for p in plans):,} bytes", flush=True)
            if args.fetch:
                needed = 0
                for plan in plans:
                    for part in plan["parts"]:
                        target = args.cache / plan["date"] / part["name"]
                        if not target.is_file() or target.stat().st_size != part["bytes"]:
                            partial = target.with_name(target.name + ".part")
                            needed += part["bytes"] - (partial.stat().st_size if partial.is_file() else 0)
                if needed > shutil.disk_usage(args.cache).free:
                    raise ValueError(f"Insufficient space for {needed:,} more bytes in the archive cache.")
                for plan in plans:
                    flight_archive.fetch(plan, args.cache)
            return
        events, sources = observations(airport, utc_days, args.cache, start, stop, zone)
        paths = path_profiles(events)
        rows = _clean(events, zone)
        mode = "tracks"
        coverage = {day: set() for day in local_days}
        for source in sources:
            for day, reported in source["local_hours_with_reports"].items():
                if day in coverage:
                    coverage[day].update(reported)
        for row in rows:
            coverage[row["date"]].add(row["minute"] // 60)
        covered = sorted(day for day, present in coverage.items() if present) if rows else []
    metadata = {
        "version": VERSION,
        "airport": code,
        "timeZone": zone.key,
        "from": first.isoformat(),
        "to": last.isoformat(),
        "season": args.season or f"{first}/{last}",
        "mode": mode,
        "inventory_sha256": digest(inventory),
        "fields": _fields(mode),
        "status": "Derived" if covered else "missing",
        "local_hours": hours,
        "coverage": "partial"
        if len(hours) < 24
        or len({date.fromisoformat(d).weekday() for d in covered}) < 7
        or len(covered) < len(local_days)
        else "sampled",
    }
    if mode == "tracks":
        metadata["public_callsign_operators"] = sorted(set(args.public_operator))
        metadata["missing_local_hours"] = {
            day: sorted(set(range(24)) - present) for day, present in coverage.items() if len(present) < 24
        }
        if metadata["missing_local_hours"]:
            metadata["coverage"] = "partial"
        metadata.update(license=LICENCE, attribution=CREDIT, source=ARCHIVE)
    result, profile = compile_week(
        rows,
        covered or local_days,
        metadata,
        sources,
        paths,
        {day: coverage[day] for day in covered} if coverage and covered else None,
    )
    if not covered:
        result["history"]["daily"] = {}
        for record in result["hourly"]:
            record.update(days=0, arrivals=None, departures=None)
        profile.update(slots={}, hours={}, weekdays={str(d): {"days": 0} for d in range(7)})
    out = args.out or inventory.with_name("flights.json")
    reference = out.with_name("flights-reference.json")
    inputs = {inventory.resolve(), Path(args.city).resolve()}
    if args.table:
        inputs.add(args.table.resolve())
    if out.resolve() == reference.resolve() or {out.resolve(), reference.resolve()} & inputs:
        raise ValueError("Choose distinct output and inventory files.")
    write_json(reference, profile)
    write_json(out, result)
    print(
        f"{code} {mode} · {len(covered)}/{len(local_days)} days · {len(rows)} movements · {len(result['flights'])} sampled · {out}"
    )
    if not rows:
        raise ValueError("No movements detected. Do not treat missing coverage as a quiet airport.")


def add_commands(commands):
    build = commands.add_parser("flights", help="Compile local movements (docs/FLIGHTS.md).")
    build.add_argument("city")
    build.add_argument("--airport", required=True, metavar="ICAO")
    build.add_argument("--airports", type=Path, help="Override generated/ID/airports.json.")
    build.add_argument(
        "--from",
        type=date.fromisoformat,
        dest="start",
        help="First local day (default eight weeks inclusive).",
    )
    build.add_argument(
        "--to", type=date.fromisoformat, dest="end", required=True, help="Last local day, inclusive."
    )
    build.add_argument("--season", help="Label the sample period, for example winter 2026.")
    build.add_argument("--time-zone", help="IANA time zone, overrides city clock.")
    build.add_argument("--out", type=Path)
    build.add_argument(
        "--public-operator",
        action="append",
        default=[],
        metavar="ICAO",
        help="Permit screened repeated callsigns for a verified public operator. Repeat for each code.",
    )
    build.add_argument(
        "--cache", type=Path, help="External directory for release manifests and trace archives."
    )
    step = build.add_mutually_exclusive_group()
    step.add_argument(
        "--plan", action="store_true", help="Fetch release metadata and print daily sizes only."
    )
    step.add_argument("--fetch", action="store_true", help="Print sizes and fetch archives only.")
    step.add_argument(
        "--table", type=Path, help="Use a dated timetable or reported movement table instead of tracks."
    )
    check = commands.add_parser("check-flights", help="Compare a compiled week with independent counts.")
    check.add_argument("week", type=Path)
    check.add_argument("--reference", type=Path)
    check.add_argument(
        "--require-week", action="store_true", help="Require all requested dates and all 168 slots."
    )
    check.add_argument(
        "--exact",
        action="store_true",
        help="Require exact hourly counts by direction. Mix comparisons allow integer sampling error.",
    )
    check.add_argument("--absolute", type=int, default=1)
    check.add_argument("--relative", type=float, default=0.2)
    check.add_argument(
        "--mix",
        type=float,
        default=0.2,
        help="Maximum weekday mix distance. Zero also checks sparse samples.",
    )
