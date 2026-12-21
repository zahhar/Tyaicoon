# A typical week at one airport

[Airport inventory](AIRPORTS.md) · [Municipal commands](MUNICIPAL.md) · [Sampling and checks](../harness/flight_week.py)

Use the airport's local clock. The result is a sample of historical movements for simulation. It does not show live flights, certify procedures or supply navigation instructions.

## Collect history separately

First run [airport discovery](AIRPORTS.md). Choose an ICAO code with usable thresholds, designators, true headings and elevations. Substitute the profile, dates and code below. Keep the world archives in an external source cache.

```sh
./city municipal airports CITY --offline
./city municipal flights CITY --airport ZZZZ --from 2025-01-06 --to 2025-03-02 --cache ../flight-cache --plan
./city municipal flights CITY --airport ZZZZ --from 2025-01-06 --to 2025-03-02 --cache ../flight-cache --fetch
./city municipal flights CITY --airport ZZZZ --to 2025-03-02 --cache ../flight-cache --season winter
./city municipal check-flights generated/CITY/flights.json --require-week
```

- Dates are inclusive. Omit the start for 56 days ending on the specified last date. The time zone comes from `clock.timeZone` or `daylight.timeZone`. Override it with `--time-zone Europe/Paris` when needed. A local day can straddle two UTC releases.
- `--plan` requests only release metadata. Inspect **each day's bytes** first. A global day can occupy several GiB and eight weeks can require hundreds of GiB. GitHub may rate-limit a long plan. Resume later with the same cache. Plans are pinned in `YYYY-MM-DD/manifest.json`. Use a new cache to select new releases.
- `--fetch` prints all daily sizes and the total before transferring any archive. It checks free space, resumes partial downloads using HTTP Range, verifies final sizes and checks SHA-256 when published. The [adapter](../harness/flight_archive.py) tries the yearly repository and the unversioned one, first prod-0, then prod-1, then staging-0 on missing releases. It does not infer a better receiver from file size. Compare the selected source and completeness across dates.
- For a longer plan the optional `GITHUB_TOKEN` environment variable authenticates direct GitHub release metadata requests only. Without either option, compilation only reads local files. The reader streams the single tar or its ordered parts, decompresses individual trace members in memory and skips heatmaps. A missing file fails the run. There is no network dependency in district builds, checking or play.
- Pass `--airports PATH` for a custom inventory. The output defaults to `flights.json` and `flights-reference.json` alongside it. Use `--out FOLDER/flights.json` with a **separate folder per airport and season** to retain multiple runs.

## What counts

The [reader](../harness/flight_history.py) uses the [readsb trace layout](https://github.com/wiedehopf/readsb/blob/dev/README-json.md#trace-jsons). Add the point offset to the UTC epoch in seconds. Use the aircraft database field `t` for model and the reported `flight` for callsign. A point's source type is unrelated to the aircraft model. Stale reports are skipped. The reader counts malformed traces in `bad_traces` and keeps valid neighbours. Duplicate timestamps are consolidated before detection. A private in-memory key joins adjacent UTC files for a flight spanning midnight. At the outer edges of a sample there may be too few reports to classify a flight.

The [detector](../harness/flight_tracks.py) projects WGS84 positions onto each true runway heading from its displaced threshold. It requires at least 300 m of forward travel and 60 m of height change within 180 seconds, with reports no more than 120 seconds apart. Airborne points must align within 25 degrees in a narrowing corridor extending 8 km beyond the strip. A low report must be within 90 m of the axis and on the runway or within 100 m of an end. The nearest consistent end wins. Wind has no role.

A ground report is preferred. A report within 12 m of field elevation can stand in for contact without an opposing climb or descent. Standard-pressure altitude can read below the surveyed field. A reading more than 30 m below it may keep the segment connected but cannot establish contact. A confirmed touch-and-go yields an arrival and a departure. A missed approach, an overflight, a known helicopter and an unsupported gap do not establish runway contact. The event time uses the selected low report's minute. It can differ from gate or touchdown time. Rotorcraft screening uses category A7, known type codes and description cues such as Eurocopter. The list is finite. A missing or unfamiliar identifier can let a rotorcraft through.

## Files and provenance

Version 1 uses integer weekday 0 (Monday) through 6 and local minute 0 through 1439. Both occurrences of a repeated autumn hour contribute to the same wall-clock slot. A skipped spring hour has no trace coverage. Source dates, URLs, time zone, season, mode and the SHA-256 of the airport inventory accompany both outputs. Use `row.status?.[key] ?? fields[key].status` for non-null fields. Rows carry only status overrides. Null values have status `missing`. The known airport comes from the inventory. With tracks the other airport and public flight number stay null. A radio call alone cannot determine either.

- `history.daily` and `history.totals` describe the input. `totals` and the seven-row `hourly` table describe the sampled week. Missing days or hours have null counts. A zero is a counted slot within the sample. With tracks, a local hour needs a nearby valid report or detected movement. An hour with no evidence appears in `missing_local_hours` and is excluded from that slot’s median. A nearby trace cannot establish continuous receiver coverage throughout an hour. At quiet airports, a working receiver may hear nothing. Such a missing hour can fail `--require-week`. No detected movements in the entire window produces a missing report and a nonzero exit.
- For each weekday, hour and direction, compute the median across covered dates including zero counts. Round halves up, subject to the hour boundary rule below. Select that many movements, balancing airline, model and runway deficits within the slot and across the weekday. Equal scores prefer distinct minutes, then less crowded neighbours and observations closest to the representative time. SHA-256 breaks remaining ties deterministically.
- Within a slot, group a screened callsign or public service number across dates. Match the first occurrence on each date, then the second and so on. Each group can be selected once. Use its median minute rounded half up and mark the minute `Derived` when times vary. Anonymous rows retain their observed minute and available distinguishing fields. Timing alone cannot establish that two anonymous movements are the same flight.
- For a service seen at most once per date in one direction on that weekday, with times spanning two adjacent hours within 24 minutes (up to ±12 minutes), use its median minute if the chosen hour contains it. Fill the earlier hour with services unique to it first. Among flexible services prefer those with a median in the earlier hour. Use the within-hour median if necessary and prefer unused services in the later hour. Preserve the raw hourly medians in the reference. When a directional median falls exactly between two integers, round down if moving these services to their representative hours would take more observations out of the slot than it brings in. This prevents a 50/50 split from counting a lone service twice. Whole-number targets still take precedence if there are too few other candidates. For example, two services can yield a median of one movement in each of three hours. Only the representative hour retains the service identity. The excess movement keeps its observed mix attributes, has no callsign, number or opposite airport, and carries `unassigned_service: true`. The checker reports that count. No matching across weekdays or midnight.
- `runway_shares_hourly` uses weekday/hour keys, `runway_shares_monthly` uses YYYY-MM. Both use all accepted movements. The reference additionally counts each direction separately. A sparse slot cannot always represent the full mix.
- `paths` groups observations by runway end and direction. Each sample is `[along_m, right_m, height_m, movements]` relative to the threshold. Measurements are rounded to 10 m. Each movement contributes once per 500 m bin, then medians are taken across at least three movements. The profiles cover only supported portions near the runway. Turns beyond coverage, stand allocation and taxiing are unresolved. Do not extend these samples into invented published procedures.
- A future clock or worker can select the local weekday and minute offline. Live-source permission, matching, replacement, interpolation and motion belong to later integration. Keep a scheduled row distinct from a measured position.

## Independent comparison

`check-flights FILE` reads the neighboring reference or `--reference PATH`. The [reference function](../harness/flight_week.py) counts history directly before sampling. The check recomputes counts from flight rows, ignoring the supplied hourly summary. Each direction is checked against its rounded median. The hourly target is the sum of those two targets. The command also reports deviations from the unrounded median of the observed hourly totals, including the maximum difference. The median of sums can differ from the sum of medians. A successful directional check does not imply equality with the combined median. A discrepancy fails if it exceeds **both** one movement and 20% of target. Use `--exact` to reject even one missing or extra movement per hour or direction. Use `--require-week` to reject partial windows and fewer than 168 covered hours.

Both modes reject an operator, model or runway absent from the source slot for that direction. They also compare each weekday's operator, model and runway distributions separately using total variation distance (half the sum of absolute differences in proportions, including unknowns). The default limit is 0.20. With `--exact`, the limit is the smaller of the configured limit and the best attainable integer distance plus 0.05 and two movements' share (`2 / N`). This allows for the need to select observed combinations within each slot. A swap preserving the distributions and using values observed in both slots can go undetected.

For each distribution, skip the proportion comparison if the weekday target `N` is below 10 or below twice the number of observed categories for that field. Counts and checks for unseen values still apply. If all directional targets are zero, the check rejects the empty profile. For sparse history with highly variable hours, consider replaying a single covered date instead. Override tolerances with `--absolute`, `--relative` and `--mix`. Use `--mix 0` to demand identical proportions even for sparse samples where that may be impossible.

A pass checks fidelity to the source sample. Compare totals against airport statistics separately before accepting the source. Gaps near the ground, pressure errors, receiver range, aircraft without ADS-B, blocked private or military traffic and different definitions of a movement can bias the sample. Coverage can differ by runway, hour and direction. Compare several weeks in the same season and watch for missing arrival waves.

## Bring a dated table

When local history has poor coverage, pass `--table PATH` instead of a cache. Supply a reviewed, authorised local file. Example with fictional data follows.

```json
{
  "version": 1, "airport": "ZZZZ", "timeZone": "UTC", "mode": "scheduled",
  "source": {"url": "https://example.org/board", "date": "2025-01-06", "license": "CC0", "attribution": "Example airport"},
  "days": ["2025-01-06"], "local_hours": [8, 9],
  "flights": [
    {"date":"2025-01-06", "minute":515, "direction":"arrival", "other_airport":"ZZZY", "flight_number":"ZZ123"}
  ]
}
```

Declare covered dates and, for an excerpt, the same covered local hours on each date. Omit `local_hours` for complete days. Use scheduled times for `scheduled` or verified local event times for `reported`. Optional fields are `other_airport` (ICAO), `other_iata` (IATA), `flight_number`, `airline` (verified ICAO operating carrier), `airline_name` (the board label) and `type`. The board label is preserved separately and used for carrier mix when no ICAO carrier is known. Its mix key has a `name:` prefix. Neither code is inferred from a label or flight number. Omit unknowns. Deduplicate codeshares and resolve time zones upstream. Only enter public service numbers. The table carries no runway inference or callsign. It is never silently merged with track counts. A schedule check only tests the schedule. Record the provider's actual terms and keep restricted material private.

## Collect a dated board in a private study

An airport board can provide a useful scheduled sample when track coverage is
incomplete. Check the operator's terms and permission for collection and reuse
first. Keep the adapter and sanitised snapshots in the private study. Drop registrations and internal identifiers before writing to disk.
The shared command accepts a reviewed table, so each study can use its own
authorised source without a built-in scraper.

For example, a municipal study could collect the next seven local dates from
the airport's public board. Refresh that rolling window daily and retain each
completed date. Refresh the current day's statuses every 20 minutes while
collecting. Save retrieval times, source links, local time zone, coverage
hours and cancellations alongside each snapshot. A rolling refresh must not
erase the history used for earlier weeks.

Use the board's public service number and local scheduled time for a scheduled
table. Deduplicate codeshares and preserve date changes around midnight.
Keep status changes and estimated or actual times in the study, with their
meaning recorded. A cancellation or delay changes what operated. A scheduled
sample alone cannot establish what flew. Use a reported table only where the
source defines the event time and coverage. Keep the two modes separate.

Choose the study period with `--from` and `--to`. Collect separate samples
for seasonal timetables, holidays or special events and record why a date
override was chosen. A source may offer a downloadable timetable, a licensed
feed or a manually reviewed file. Replay saved files through the same adapter
to reproduce a table. Mark uncovered dates and hours as missing. Never fill
them from a different season or guess an unknown aircraft or destination.

Compile and check a reviewed table with the same commands used for tracks.
The following names and dates are examples. For one exact service day, set
both bounds to that date and omit `--require-week`. A single week preserves
the dates' schedules. A longer sample uses weekday medians. A holiday week
is useful for replay but may misrepresent ordinary weekday demand.

```sh
./city municipal flights CITY --airport ZZZZ --from 2025-01-06 --to 2025-03-02 --table ../study/board/winter.json --out ../study/winter/flights.json
./city municipal check-flights ../study/winter/flights.json --require-week
```

Compare hourly counts and carrier/type mix with the source snapshots and
published airport totals where available. Record differences, coverage and
source terms in the study. A passing check measures agreement with the
provided table. It cannot verify that every scheduled flight operated.

## Privacy and credit

Never distribute raw traces, addresses or registrations. Track callsigns are withheld from exports by default, including frequent private operators. Matching can still use screened calls in memory. To include callsigns of verified public services, pass `--public-operator ZZZ` once per reviewed ICAO operator designator. This fictional example is not an operator list. Record the evidence for each choice in the private study. The export records the list in `public_callsign_operators`. The source screening and frequency threshold always apply. A table's public service numbers are independent of this setting. It screens registration and address matches and blocked calls, keeps plausible three-letter operator prefixes only after three movements and suppresses callsigns occurring on fewer than three distinct local dates. Unresolved tracks are pooled as `general aviation` for presentation. This is an estimate and can include unidentified scheduled services. The entire trace is screened for privacy flags and known registration and address matches before any point is accepted. A three-letter prefix and repeated service are heuristics. Neither proves a public airline service if source privacy metadata is incomplete. Unknown totals include privacy suppression. Only aggregate paths leave the detector.

For [adsb.lol history](https://www.adsb.lol/docs/open-data/historical/), retain release links and date ranges. Credit **Contains information from adsb.lol and contributors, adapted under ODbL 1.0.** Publish derived databases under the [Open Database License 1.0](https://opendatacommons.org/licenses/odbl/1-0/) with the licence, notice of changes and access to the derived database. Retain the [airport inventory credits](AIRPORTS.md) as applicable, including OpenStreetMap contributors and OurAirports. Separate tables retain their provider's terms. No real dumps, schedules or airport-specific results belong in the repository.

Run the fictional tests with `.venv/bin/python -m unittest discover -s tests -p 'test_flight*.py'`.
