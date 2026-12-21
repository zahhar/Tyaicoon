# SPDX-License-Identifier: GPL-3.0-or-later
"""Read daily readsb traces without extracting files or exporting aircraft identities."""

import gzip
import io
import json
import math
import re
import tarfile
import zlib
from collections import defaultdict
from datetime import UTC, datetime, timedelta

from . import flight_archive

# Limits per aircraft, including protection against accidentally reading heatmaps as traces.
MAX_JSON = 32 * 1024 * 1024
CALL = re.compile(r"[A-Z]{3}(?=[0-9A-Z]*[0-9])[0-9A-Z]{1,5}")
TYPE = re.compile(r"[A-Z][A-Z0-9]{1,3}")


def _number(value):
    return type(value) in (float, int) and math.isfinite(value)


def _code(value):
    return value.strip().upper() if isinstance(value, str) else ""


def _identity(value):
    return re.sub("[^A-Z0-9]", "", _code(value))


def read_points(data, centre, start, stop):
    """Keep local observations only. A point's 'type' is a receiver source, not a model."""
    lon, lat = centre
    width = min(180, 0.35 / max(0.001, math.cos(math.radians(lat))))
    if not isinstance(data, dict):
        raise ValueError("Invalid trace header")
    base = data.get("timestamp")
    if not _number(base) or not isinstance(data.get("trace"), list):
        raise ValueError("Invalid trace header")
    excluded = {_identity(data.get(k)) for k in ("icao", "hex", "r")}
    model, category, call = _code(data.get("t")), _code(data.get("category")), _code(data.get("flight"))
    description = _code(data.get("desc"))
    flags = data.get("dbFlags")
    if flags is not None and (type(flags) is not int or flags < 0):
        raise ValueError("Invalid trace database flags")
    private = bool((flags or 0) & 15)
    # A later point can identify or block the whole trace. Screen it before
    # yielding even the first observation, including points outside the window.
    for row in data["trace"]:
        if isinstance(row, list) and len(row) >= 9 and isinstance(row[8], dict):
            detail = row[8]
            excluded.update(_identity(detail[k]) for k in ("r", "hex", "icao") if k in detail)
            flags = detail.get("dbFlags")
            if flags is not None and (type(flags) is not int or flags < 0):
                raise ValueError("Invalid trace database flags")
            private |= bool((flags or 0) & 15)
    for row in data["trace"]:
        if not isinstance(row, list) or len(row) < 9 or not _number(row[0]):
            continue
        if row[6] is not None and (type(row[6]) is not int or row[6] < 0):
            raise ValueError("Invalid trace position flags")
        t = base + row[0]
        if t >= stop:
            break
        detail = row[8] if isinstance(row[8], dict) else {}
        if "flight" in detail or (row[6] or 0) & 2:
            call = _code(detail.get("flight"))
        category = _code(detail.get("category")) or category
        description = _code(detail.get("desc")) or description
        model = _code(detail.get("t")) or model
        if (
            t < start
            or not _number(row[1])
            or not _number(row[2])
            or abs(row[1] - lat) > 0.35
            or abs((row[2] - lon + 180) % 360 - 180) > width
            or (row[6] or 0) & 1
        ):
            continue
        ground = row[3] == "ground"
        feet = row[3] if _number(row[3]) else row[10] if len(row) > 10 else None
        valid = (
            call
            and not private
            and CALL.fullmatch(call)
            and call not in excluded
            and not re.fullmatch("[A-F0-9]{6}", call)
        )
        yield dict(
            timestamp=t,
            lat=row[1],
            lon=row[2],
            ground=ground,
            track=row[5],
            altitude_m=feet * 0.3048 if _number(feet) else None,
            callsign=call if valid else None,
            category=category,
            description=description,
            type=model if TYPE.fullmatch(model) and model not in excluded else None,
        )


def _traces(stream, centre, start, stop, stats):
    # Read each trace once. Never extract archive member paths onto the filesystem.
    with tarfile.open(fileobj=stream, mode="r|*", bufsize=256 * 1024) as archive:
        for member in archive:
            if not (
                member.isfile()
                and "traces" in member.name.split("/")
                and member.name.endswith((".json", ".json.gz"))
            ):
                continue
            stats["traces"] += 1
            try:
                if member.size > MAX_JSON:
                    raise ValueError("Oversized trace member")
                compressed = archive.extractfile(member).read()
                if compressed.startswith(b"\x1f\x8b"):
                    with gzip.GzipFile(fileobj=io.BytesIO(compressed)) as source:
                        raw = source.read(MAX_JSON + 1)
                else:
                    raw = compressed
                if len(raw) > MAX_JSON:
                    raise ValueError("Oversized trace JSON")
                data = json.loads(raw)
                points = list(read_points(data, centre, start, stop))
            except (ValueError, TypeError, OSError, EOFError, OverflowError, zlib.error):
                stats["bad_traces"] = stats.get("bad_traces", 0) + 1
                continue
            if points:
                stats["nearby_traces"] += 1
                # Only this in-memory join key stitches a flight across UTC midnight.
                yield _code(data.get("icao")) or member.name, points


def observations(airport, days, cache, start, stop, zone=UTC):
    """Stitch adjacent archives with a short overlap. Retain at most one day and a boundary."""
    from .flight_tracks import detect_movements

    source_days, events, previous = [], [], {}
    for day in days:
        meta = flight_archive.manifest(day, cache)
        stats = dict(
            date=day.isoformat(),
            url=meta["url"],
            bytes=meta["bytes"],
            traces=0,
            nearby_traces=0,
            bad_traces=0,
        )
        source_days.append(stats)
        midnight = datetime.combine(day, datetime.min.time(), UTC)
        boundary = (midnight + timedelta(days=1)).timestamp()
        tracks = defaultdict(list, previous)
        low_days = set()
        hours = defaultdict(set)
        try:
            with flight_archive.open_day(day, cache) as stream:
                for key, points in _traces(stream, airport["reference_point"]["value"], start, stop, stats):
                    tracks[key].extend(points)
                    for point in points:
                        local = datetime.fromtimestamp(point["timestamp"], zone)
                        hours[local.date().isoformat()].add(local.hour)
                        if point["ground"]:
                            low_days.add(local.date().isoformat())
        except (tarfile.TarError, EOFError, gzip.BadGzipFile, json.JSONDecodeError) as error:
            raise ValueError(f"Corrupt flight archive for {day}") from error
        stats["local_days_with_ground_reports"] = sorted(low_days)
        stats["local_hours_with_reports"] = {date: sorted(hours[date]) for date in sorted(hours)}
        if not stats["traces"]:
            raise ValueError(f"No readsb traces in archive for {day}")
        previous = {}
        # Resolve the last ten minutes only after adding the next day's first reports.
        cutoff = boundary - 600 if day != days[-1] else stop
        lower = midnight.timestamp() - 600 if day != days[0] else start
        for key, points in tracks.items():
            ordered = sorted(points, key=lambda p: p["timestamp"])
            events.extend(
                e
                for e in detect_movements(airport, ordered)
                if max(start, lower) <= e["timestamp"] < min(stop, cutoff)
            )
            if ordered[-1]["timestamp"] >= cutoff - 240:
                previous[key] = [p for p in ordered if p["timestamp"] >= cutoff - 240]
    return events, source_days
