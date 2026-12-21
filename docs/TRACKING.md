# Resume a city study

[Research](RESEARCH.md) · [Field guide](FIELDWORK.md) · [Opening and credits](PRESENTATION.md)

Ask the agent to read `PROGRESS.md` before resuming. It starts with the next actions and the counts for planned, completed, blocked, skipped and deferred work. Each row keeps the last note and its evidence. The dated history preserves earlier notes.

## Start once

`./city research start` creates the tracker alongside `BRIEF.md` and `sources.json`. To add one to a project that already exists, use a separate study folder and run the first line once.

```sh
./city track ../harbor-study --init "Alder Harbor"
./city track ../harbor-study
```

## Record what changed

Use a stable ID from the table. Give counts a clear unit and explain the area or date they cover. A useful note tells the next agent where to look.

```sh
./city track ../harbor-study buildings --status active --progress 8/12 \
  --note "Reviewed eight waterfront roofs from the normal camera" \
  --next "Check the four houses behind the ferry stop" --evidence views/quay.png
./city track ../harbor-study terrain --status blocked \
  --note "The two flight sheets list different height datums" \
  --next "Read the survey notes before joining them"
./city track ../harbor-study pier-lights --label "Check supports on the east pier" \
  --note "Night photo lacks a date" --next "Compare the lamp inventory"
./city track ../harbor-study intro --status done --progress 2/2 \
  --note "Desktop and phone framing checked" --evidence views/opening
./city track ../harbor-study --json
```

A new task added with `--label` goes to the backlog. Promote it with `--status active`. Record a reason with `--note` for `blocked` or `skipped`. Use `todo` to return work to the queue. Closing with `done` needs `--evidence` and complete unit counts when supplied. Reopen a task if a new source invalidates the result. Enter only real checks and evidence. These commands illustrate the format.

The planned count includes todo, active, blocked and done. It excludes skipped tasks and the backlog. A city with 8 of 17 stages done can still have only one district built. Use separate counts for kilometres, buildings, stops and reviewed views. The tool records the operator's claims. It cannot certify the linked evidence.

## Registration after launch

Run `./city track STUDY registry --status active --next "Verify the hosted card and listing"` when preparing a public travel release, including a changed pin. After the [registry check](CITY-CARD.md), record evidence of the matching published entry in `index-v2.json` and, for airports, its projection in `index.json`. Leave pending approval blocked with a reason. Skip with a reason for private builds, declined participation or no usable gateways. Existing logs show the reminder after release and gain the stage on the first explicit update.

## Older studies

Read existing logs as usual. An older study can add the separate [water task](WATER.md) with `./city track STUDY water --status active --next "Check banks and seasonal service"`. First check whether that ID is already in use. This leaves prior terrain evidence and history intact. Add a `water` source row to an older register using the same fields as its other topics. Reference the previous terrain work if it already covers waterways.

## Hand off

1. Read the current study and compare the latest output with the recorded evidence.
2. Update the tracker after a meaningful change. Include the decision, uncertainty, source date, acceptance check and next action where relevant.
3. Put optional follow-ups in the backlog. Leave blocked tasks visible in the plan.
4. Before ending the session, verify the resume section and share the playable view, completed scope and largest remaining gap.

`progress.json` is the authoritative local file. `PROGRESS.md` is generated from it, so edit through the command. Writes are serialized by a local lock. Parallel workers should return evidence to the lead for review. Keep raw research, the tracker and confidential notes outside the public release.
