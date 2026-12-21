# SPDX-License-Identifier: GPL-3.0-or-later
"""Pull configured Spinta datasets into a project's external cache.

The host provides the API root, dataset paths, filters, columns, expected row ranges,
request pacing, licence status and cache keys. Use a distinct key for each query.

The API (Spinta, no key) answers `?select(...)&filter&sort(_id)&limit(n)`. A pull pages by the unique `_id` key
(`_id>"<last>"`), retries a page that fails or comes back as something other than a data page, waits between
requests and keeps the answer as one gzip JSON file with a receipt next to the cache's other receipts
(`.receipts/<key>.json`, the shape `BuildContext.fetch` writes, plus the query, the retrieval date and the row count).
A second run reuses the file after checking its checksum and does not touch the network.
"""

import gzip
import hashlib
import json
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

from .context import digest, write_bytes, write_json

USER_AGENT = "open-data-fetch/1.0"
# Anything that is not a data page (the API sometimes answers a transient HTML error page) is retried.
BACKOFF_SECONDS = 2.0


class PullError(RuntimeError):
    pass


def curl_get(url, timeout=120):
    """The body of one GET. A failed status raises subprocess.CalledProcessError."""
    command = [
        "curl",
        "--disable",
        "--globoff",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--fail",
        "--silent",
        "--show-error",
        "--location",
        "--connect-timeout",
        "20",
        "--max-time",
        str(timeout),
        "--header",
        "User-Agent: " + USER_AGENT,
        "--",
        url,
    ]
    return subprocess.run(command, capture_output=True, check=True).stdout


def query_url(config, spec, extra=(), select=True):
    base = config["api"] + spec["dataset"] + "/:format/json"
    parts = []
    if select:
        parts.append("select(" + ",".join(["_id", *spec["select"]]) + ")")
    parts.extend(spec["filter"])
    parts.extend(extra)
    quoted = [quote(part, safe="()=,!._:-") for part in parts]
    return base + ("?" + "&".join(quoted) if quoted else "")


def get_page(fetch, url, attempts, sleep):
    """The `_data` list of one page, retrying transient failures."""
    problem = None
    for attempt in range(attempts):
        if attempt:
            sleep(BACKOFF_SECONDS * 2 ** (attempt - 1))
        try:
            body = fetch(url)
        except (subprocess.SubprocessError, OSError) as error:
            problem = f"request failed: {error}"
            continue
        try:
            document = json.loads(body)
        except ValueError:
            problem = "not JSON (an error page?): " + body[:80].decode("utf-8", "replace")
            continue
        if not isinstance(document, dict) or not isinstance(document.get("_data"), list):
            problem = "no _data list in the answer"
            continue
        return document["_data"]
    raise PullError(f"Giving up after {attempts} attempts at {url}: {problem}")


def pull_rows(config, spec, fetch=curl_get, sleep=time.sleep):
    """(rows, requests, api_count) for one dataset spec; each row loses its `_id` after it has served as the page key."""
    page = config["page_size"]
    if not isinstance(page, int) or page < 1:
        raise ValueError("page_size must be a positive integer")
    attempts = config["attempts"]
    counted = get_page(fetch, query_url(config, spec, ["count()"], select=False), attempts, sleep)
    api_count = counted[0]["count()"] if counted and "count()" in counted[0] else None
    rows, seen, last, requests = [], set(), None, 1
    while True:
        extra = ([f'_id>"{last}"'] if last else []) + ["sort(_id)", f"limit({page})"]
        sleep(config["delay_seconds"])
        data = get_page(fetch, query_url(config, spec, extra), attempts, sleep)
        requests += 1
        for row in data:
            identifier = row.pop("_id", None)
            if identifier is None or identifier in seen:
                raise PullError(
                    "A row without a unique _id key: paging by _id is not safe for " + spec["dataset"]
                )
            seen.add(identifier)
            last = identifier
            rows.append(row)
        if len(data) < page:
            return rows, requests, api_count


def check_count(spec, rows, api_count):
    low, high = spec["expect_rows"]
    if not low <= len(rows) <= high:
        raise PullError(f"{spec['dataset']}: {len(rows)} rows, expected {low} to {high}; not stored")
    if api_count is not None and abs(api_count - len(rows)) > max(5, api_count // 200):
        raise PullError(f"{spec['dataset']}: {len(rows)} rows but the API counted {api_count}; not stored")


def _paths(cache, key):
    """Keep downloads and their receipts under the external cache root."""
    root = Path(cache).resolve()
    path = root / key
    receipt = root / ".receipts" / (key + ".json")
    if not key or key.startswith(".") or Path(key).is_absolute() or ".." in Path(key).parts:
        raise ValueError(f"Invalid source cache key: {key}")
    if not all(p.resolve().is_relative_to(root) for p in (path, receipt)):
        raise ValueError(f"Source cache path outside the cache: {key}")
    return path, receipt


def store(cache, config, spec, rows, requests, api_count, today):
    """Write the gzip file and its receipt; return the receipt."""
    path, receipt_path = _paths(cache, spec["key"])
    payload = json.dumps({"_data": rows}, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    # mtime 0: the same rows always give the same bytes.
    blob = gzip.compress(payload, compresslevel=9, mtime=0)
    write_bytes(path, blob)
    receipt = dict(
        url=query_url(config, spec, select=False),
        request_body_sha256=None,
        key=spec["key"],
        bytes=len(blob),
        sha256=hashlib.sha256(blob).hexdigest(),
        cached_at_utc=datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat(),
        retrieved=today,
        name=spec["name"],
        portal=spec["portal"],
        rows=len(rows),
        api_count=api_count,
        requests=requests,
        columns=spec["select"],
        filter=spec["filter"],
        paging="sort(_id), _id>last, limit(%d)" % config["page_size"],
        uncompressed_bytes=len(payload),
        licence=config["licence"],
        licence_status=config["licence_status"],
    )
    write_json(receipt_path, receipt)
    return receipt


def cached(cache, spec):
    """The receipt of a verified cached pull, or None when the file or its receipt is missing."""
    path, receipt_path = _paths(cache, spec["key"])
    if not path.is_file() or not receipt_path.is_file():
        return None
    receipt = json.loads(receipt_path.read_text())
    found = digest(path)
    if found != receipt["sha256"]:
        raise PullError(f"Checksum differs from the receipt: {spec['key']}. Remove both files to pull again.")
    return receipt


def ensure(
    cache,
    config,
    names=None,
    *,
    offline=False,
    refresh=False,
    fetch=curl_get,
    sleep=time.sleep,
    today=None,
    log=print,
):
    """Pull every missing dataset (or the named ones); {name: receipt}. A cached pull is reused, never fetched again."""
    today = today or datetime.now(timezone.utc).date().isoformat()
    receipts = {}
    for name, spec in config["pulls"].items():
        if names and name not in names:
            continue
        receipt = None if refresh else cached(cache, spec)
        if receipt is None:
            if offline:
                raise FileNotFoundError(f"Missing offline source: {spec['key']}")
            log(f"pulling {name}: {spec['dataset']}")
            rows, requests, api_count = pull_rows(config, spec, fetch, sleep)
            check_count(spec, rows, api_count)
            receipt = store(cache, config, spec, rows, requests, api_count, today)
            log(f"  {len(rows)} rows in {requests} requests, {receipt['bytes']} bytes")
        else:
            log(f"cached {name}: {receipt['rows']} rows, {receipt['bytes']} bytes")
        receipts[name] = receipt
    return receipts


def read_rows(cache, spec):
    """The rows of a verified cached pull."""
    if cached(cache, spec) is None:
        raise FileNotFoundError(f"Missing source: {spec['key']}")
    with gzip.open(Path(cache) / spec["key"], "rb") as stream:
        return json.loads(stream.read())["_data"]
