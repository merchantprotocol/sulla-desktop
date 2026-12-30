# Morning Report & Goal Journal

A Sulla Marketplace package that gives anyone a working Morning Report dashboard and
Goal Journal, filled with **their own** data. Nothing in it is tied to one person:
names, timezone and schedule are all configurable, and the starter journal is empty.

> Status: source only. Publishing waits on Marketplace Files support in Sulla Cloud.
> See [INSTALL.md](INSTALL.md) for the publish command.

## What's inside

| Path | What it is |
| --- | --- |
| `package.yaml` | Package manifest: slug, title, version and the three `items` in the shape `sulla marketplace/publish` accepts. |
| `files/Dashboards/morning-report/_sulla-app.yaml` | Files App manifest: two pages, `.json`/`.md` read, `.json` write, chat bound to `goal-coach` on the `morning-checkin`, `evening-autopsy` and `default` threads. |
| `files/Dashboards/morning-report/index.html` | The Morning Report: Goal Progress (12-week, weekly and daily Big 3, streaks, history) plus today's schedule, Decide items, active projects and routine health from `data.json`. |
| `files/Dashboards/morning-report/checkin-funnel.html` | The Morning Ignition and Evening Excuse Autopsy check-in funnel with live goal-coach chat. |
| `files/Dashboards/morning-report/journal.json` | Clean starter Goal Journal (empty goals, history and drafts; empty settings). Seed-only. |
| `agents/goal-coach/` | `config.yaml` + `prompt.md` for the narrow, zero-tool accountability coach. |
| `files/Dashboards/morning-report/collector/generate_morning_report.py` | Deterministic stdlib-only collector that writes `data.json`. Ships in the Files item and installs to `Dashboards/morning-report/collector/`. |
| `files/Dashboards/morning-report/collector/test_projects_collector.py` | Maintainer fixture test for the projects collector (`python3 -I -B test_projects_collector.py`). Excluded from the published bundle. |
| `workflows/morning-report/workflow.yaml` | Daily schedule trigger (6:30 AM local time by default) and one exec node that runs the installed collector. |
| `workflows/morning-report/_folder-metadata.yaml` | Folder description for Sulla Files. |

Why the collector lives under `files/`: a Marketplace workflow item carries only its
workflow definition, not sibling scripts, and a Files item can only install under
`Dashboards/`, `Templates/` or `Documents/`. So the script ships with the Files App and the
workflow's exec command points at
`${SULLA_FILES_ROOT:-/mnt/sulla-files}/Dashboards/morning-report/collector/generate_morning_report.py`.

## How it works

1. **Every morning** the `morning-report` workflow runs `collector/generate_morning_report.py`. It reads
   (read-only) today's calendar events, pending Decide approvals/questions and workflow health
   from Sulla's Postgres, plus active projects from `Memory/MEMORY.md` and `Projects/*/TASKS.md`
   in your Sulla Files. It redacts secrets, validates the `schemaVersion: 1` contract and writes
   `Dashboards/morning-report/data.json`.
2. **The dashboard** (`index.html`) reads `data.json` and your `journal.json`. Before the first
   collector run it shows a friendly "No report yet" notice instead of an error.
3. **Check-ins** (`checkin-funnel.html`) walk you through six short stages (morning and evening each have six before the commit step), then the goal-coach
   agent sharpens your plan, pushes back on hedges and locks your commitment into `journal.json`
   through fenced JSON blocks (`goal-coach-proposal`, `goal-coach-state`, `goal-coach-commit`).
4. If a source is missing (no database, no `Memory/MEMORY.md`, no `Projects/`), the collector
   still writes a valid snapshot with empty sections and a notice, and exits 0.

## Configuration

All knobs are optional. Defaults work on a fresh install.

| Knob | Where | Default | Effect |
| --- | --- | --- | --- |
| `settings.displayName` | `Dashboards/morning-report/journal.json` | `""` | Check-in greeting: "Morning, Alex." when set, "Morning." when empty. Also lets the collector flag "needs Alex" project lines as blocked. |
| `settings.timezone` | `Dashboards/morning-report/journal.json` | `""` (local) | IANA name (e.g. `Europe/Berlin`) for display times and day rollover in both pages and "today" in the collector. When empty, the first page load saves the browser's timezone here (never overwrites a set value). |
| `timezone` (top level) | `journal.json` | `""` | Legacy field, honoured when `settings.timezone` is empty. |
| Schedule `hour` / `minute` | `Use Cases/workflows/morning-report/workflow.yaml` | `6` / `30` | When the collector runs. |
| Schedule `timezone` | `workflow.yaml` | `""` | Empty = the computer's local timezone (Sulla's scheduler default). |
| `SULLA_FILES_ROOT` | env for the collector | `/mnt/sulla-files` | Root for every path the collector reads and writes, and for the exec command path. |
| `SULLA_TZ`, then `TZ` | env for the collector | unset | Timezone fallback when the journal doesn't set one; after that the system timezone, then `UTC`. |
| `SULLA_CLI` | env for the collector | `sulla` | CLI used for read-only `pg/queryall` calls. |

## Privacy: what is and isn't uploaded

When this package is **published**, the Marketplace bundle contains only the files in this
folder's shape:

- **Uploaded:** the two HTML pages, `_sulla-app.yaml`, the empty starter `journal.json`
  (seed-only), `collector/generate_morning_report.py`, the goal-coach `config.yaml`/`prompt.md`,
  and the workflow definition.
- **Never uploaded:** `data.json` and `collector/test_projects_collector.py` (excluded in
  `package.yaml`), your real `journal.json`
  contents (as long as you publish from a profile holding the starter copy, see INSTALL.md),
  calendar events, Decide items, project notes, chat threads or any database rows.
  The publish pipeline also blocks secrets and local home-folder paths.

When it's **installed**, everything stays local: the collector reads your own Sulla
database and Files, the pages read and write only `Dashboards/morning-report/*.json`, and
goal-coach chats run through your own Sulla agent. Nothing is sent back to the publisher.
