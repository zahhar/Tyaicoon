# SPDX-License-Identifier: GPL-3.0-or-later
"""One resumable, local record per city study. The JSON is authoritative."""

import fcntl
import json
import re
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

from .context import write_json

STAGES = {
    "brief": "Place, date, boundaries and recognisable views",
    "research": "Source availability, coverage and reuse terms",
    "survey": "Buildings, landmarks, street furniture and local inventories",
    "terrain": "LiDAR, ground and coverage gaps",
    "water": "Water surfaces, banks, flow, crossings and seasonal navigation",
    "buildings": "Ordinary roofs, landmarks and courtyards",
    "streets": "Roads, crossings, bridges and signals",
    "details": "Fountains, art, schools, shops, parks and lighting",
    "traffic": "Typical vehicles, demand and lane behaviour",
    "transit": "Timetable, fleet, stops and route checks",
    "stories": "Verified facts, stories and sources",
    "intro": "Opening subject, greeting and camera",
    "credits": "Contributors, artwork and source register",
    "build": "Cold build, cache, tile verification and second area",
    "review": "Desktop, phone, day, night and comparison views",
    "release": "Package, credits and publication decision",
    "registry": "Verify city registration after HTTPS launch or record why it is skipped",
}
STATES = ("todo", "active", "blocked", "done", "skipped", "backlog")


def register(commands):
    parser = commands.add_parser("track", help="Read or update the local project log and backlog.")
    parser.add_argument("folder", type=Path, help="City study directory")
    parser.add_argument("task", nargs="?", help="Stage ID or a new task ID with --label")
    parser.add_argument("--init", metavar="CITY", help="Start a tracker for an existing city")
    parser.add_argument("--label", help="Describe a new task, initially in the backlog")
    parser.add_argument("--status", choices=STATES)
    parser.add_argument("--progress", metavar="N/TOTAL", help="Completed and planned units for this task")
    parser.add_argument("--note", help="What changed, what is uncertain, or why this is blocked")
    parser.add_argument("--next", dest="next_step", help="Where the next session should start")
    parser.add_argument("--evidence", help="A checked file, view, test command or source")
    parser.add_argument("--json", action="store_true", help="Print the full machine-readable record")


def clean(value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("Provide non-empty progress text")
    return " ".join(value.split())


def show(value):
    return str(value).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("|", r"\|")


def report(data):
    tasks = data["tasks"]
    totals = Counter(t["status"] for t in tasks.values())
    planned = len(tasks) - totals["skipped"] - totals["backlog"]
    lines = [
        f"# {show(data['city'])} · Work log",
        "",
        f"**{totals['done']}/{planned} planned tasks complete** · "
        f"{totals['active']} active · {totals['blocked']} blocked · "
        f"{totals['skipped']} skipped · {totals['backlog']} in backlog",
        "",
        "Task counts exclude skipped work and backlog. They do not measure geographic coverage.",
        "",
        "## Resume",
        "",
    ]
    if (tasks.get("release", {}).get("status") == "done"
            and tasks.get("registry", {}).get("status") not in ("done", "skipped")):
        lines.append("- **After launch** · Check the public city card and registry permission (docs/CITY-CARD.md).")
    current = [(key, t) for key, t in tasks.items() if t["status"] in ("active", "blocked")]
    if not current:
        current = [(key, t) for key, t in tasks.items() if t["status"] == "todo"][:1]
    for key, t in current:
        lines.append(
            f"- **{key}** · {t['status']} · {show(t.get('next_step') or t.get('note') or t['label'])}"
        )
    if not current:
        lines.append("Review the backlog and evidence before closing the study.")
    for title, deferred in [("Work by stage", False), ("Backlog", True)]:
        lines += [
            "",
            f"## {title}",
            "",
            "| ID | Task | Status | Units | Last note | Next step | Evidence |",
            "| --- | --- | --- | --- | --- | --- | --- |",
        ]
        for key, t in tasks.items():
            if (t["status"] == "backlog") != deferred:
                continue
            row = [
                key,
                t["label"],
                t["status"],
                *(t.get(k, "") for k in ("progress", "note", "next_step", "evidence")),
            ]
            lines.append("| " + " | ".join(show(x) for x in row) + " |")
    lines += ["", "## History", ""]
    for entry in reversed(data["history"]):
        parts = [entry["at"], entry["task"], entry["status"]]
        for field in ("progress", "note", "next_step", "evidence"):
            if field in entry:
                parts.append(field.replace("_", " ") + " — " + show(entry[field]))
        lines.append("- " + " · ".join(parts))
    lines += ["", "Generated from progress.json. Use `./city track` to record changes.", ""]
    return "\n".join(lines)


def update(data, key, *, label=None, status=None, progress=None, note=None, next_step=None, evidence=None):
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,62}", key):
        raise ValueError("Use lowercase task IDs with digits and hyphens")
    tasks = data["tasks"]
    if label is not None:
        if key in tasks:
            raise ValueError(f"{key} already exists. Omit --label when updating it")
        tasks[key] = dict(label=clean(label), status="backlog")
    if key not in tasks and key in STAGES:
        # Older studies gain a new stage on its first explicit update, never on a read.
        tasks[key] = dict(label=STAGES[key], status="todo")
    if key not in tasks:
        raise ValueError(f"Unknown task {key}. Use --label to create it")
    item = tasks[key]
    previous = item["status"]
    status = status or previous
    if status not in STATES:
        raise ValueError("Unknown tracking state")
    fields = {
        k: clean(v)
        for k, v in dict(progress=progress, note=note, next_step=next_step, evidence=evidence).items()
        if v is not None
    }
    if status == "done" and previous != "done" and not evidence:
        raise ValueError("Record --evidence when closing a task")
    if status in ("blocked", "skipped") and status != previous and not note:
        raise ValueError("Record the reason with --note")
    units = fields.get("progress", item.get("progress"))
    if units:
        if not re.fullmatch(r"[0-9]+/[1-9][0-9]*", units):
            raise ValueError("Use completed/planned units, for example 3/7")
        done, total = map(int, units.split("/"))
        if done > total or (status == "done" and done != total):
            raise ValueError("Progress must match the declared scope before completion")
    if status in ("done", "skipped") or status != previous:
        item.pop("next_step", None)
    if status != previous:
        item.pop("evidence", None)
    item.update(fields, status=status)
    data["history"].append(
        dict(at=datetime.now(timezone.utc).isoformat(timespec="seconds"), task=key, status=status, **fields)
    )


def record(folder, *, city=None, task=None, **changes):
    folder = Path(folder)
    path = folder / "progress.json"
    view = folder / "PROGRESS.md"
    if city is not None:
        folder.mkdir(parents=True, exist_ok=True)
    if not folder.is_dir():
        raise ValueError("Use research start or track STUDY --init CITY first")
    with (folder / ".progress.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if city is not None:
            if path.exists() or view.exists():
                raise ValueError("A tracker already exists. Read or update it without --init")
            data = dict(
                version=1,
                city=clean(city),
                tasks={key: dict(label=label, status="todo") for key, label in STAGES.items()},
                history=[],
            )
        else:
            if not path.is_file():
                raise ValueError("No tracker. Run ./city track STUDY --init CITY")
            data = json.loads(path.read_text(encoding="utf-8"))
            if (
                not isinstance(data, dict)
                or data.get("version") != 1
                or not isinstance(data.get("tasks"), dict)
                or not isinstance(data.get("history"), list)
            ):
                raise ValueError("Expected a version 1 tracker")
        if task:
            update(data, task, **changes)
        body = report(data)
        if city is not None or task:
            write_json(path, data, pretty=True)
        if not view.exists() or view.read_text(encoding="utf-8") != body:
            draft = folder / ".PROGRESS.md.tmp"
            draft.write_text(body, encoding="utf-8")
            draft.replace(view)
        return data


def command(args):
    fields = {k: getattr(args, k) for k in ("label", "status", "progress", "note", "next_step", "evidence")}
    if bool(args.task) != any(v is not None for v in fields.values()):
        raise ValueError("Give both the task ID and the changes, or omit both to read the tracker")
    data = record(args.folder, city=args.init, task=args.task, **fields)
    print(json.dumps(data, ensure_ascii=False, indent=2) if args.json else report(data))
