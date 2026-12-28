# Install, configure and publish

## 1. Install

From the Marketplace tab, open **Morning Report & Goal Journal** and click Install, or run:

```bash
sulla marketplace/download '{"kind":"package","slug":"morning-report-goal-journal"}'
```

This installs three things in one transaction:

- `Dashboards/morning-report/` in your Sulla Files (the Files App; `journal.json` is a clean starter,
  and `collector/generate_morning_report.py` is the script the workflow runs)
- the `goal-coach` agent
- the `morning-report` workflow in `Use Cases/workflows/morning-report/` (its exec node runs
  `${SULLA_FILES_ROOT:-/mnt/sulla-files}/Dashboards/morning-report/collector/generate_morning_report.py`)

## 2. First open and the trust banner

Open `Dashboards/morning-report/index.html` in Sulla Files. The first time, Sulla shows a
trust banner for the Files App. Click **Allow**. Until you do, the page is a read-only preview:
Goal Progress can't save to `journal.json` and the check-in chat is off.

Before the collector has run, the dashboard shows **"No report yet"** in place of the
schedule, Decide items, projects and routines. That's expected.

## 3. First collector run

The workflow runs daily at 6:30 AM local time. To fill the dashboard now, click
**Refresh now** on the dashboard (it sends Sulla a chat prompt asking it to run the
`morning-report` workflow), or run
the workflow from the Workflows/Routines screen. When it finishes, `data.json` appears next
to `index.html` and the dashboard updates by itself.

If Sulla's database is unreachable, the run still succeeds: the snapshot just has empty
sections, and the dashboard lists the reason under collector notices.

## 4. Change the time, timezone or display name

- **Run time:** edit `Use Cases/workflows/morning-report/workflow.yaml` and change `hour` /
  `minute` on the schedule node (24-hour clock).
- **Schedule timezone:** the schedule's `timezone: ""` means "this computer's local time".
  Set an IANA name (for example `"America/Chicago"` or `"Europe/Berlin"`) to pin it.
- **Journal timezone** (day rollover in both pages, "today" in the collector): set
  `settings.timezone` in `Dashboards/morning-report/journal.json`. When it's empty, the first
  page you open (dashboard or check-ins) saves your browser's timezone there, so the collector
  uses your zone from its next run on. Change it any time; a non-empty value is never overwritten.
  Both pages always show times in this zone (or your browser's zone), never the collector's.
- **Display name** (the "Morning, Alex." greeting): set `settings.displayName` in
  `journal.json`. Empty = "Morning." / "Evening.".

```json
"settings": { "displayName": "Alex", "timezone": "America/Chicago" }
```

Advanced, for the collector only: `SULLA_FILES_ROOT` (default `/mnt/sulla-files`),
`SULLA_TZ` / `TZ` (timezone fallbacks), `SULLA_CLI` (default `sulla`).

## 5. Update and uninstall

- **Update:** `sulla marketplace/update '{"kind":"package","slug":"morning-report-goal-journal"}'`.
  `journal.json` is seed-only, so updates never overwrite your goals, history or settings.
  The pages and `collector/generate_morning_report.py` are replaced with the new version;
  if you edited one locally the update stops and lists it, and only `"overwrite": true` replaces it.
- **Uninstall:** `sulla marketplace/uninstall '{"kind":"package","slug":"morning-report-goal-journal"}'`.
  By default your `journal.json`, your generated `data.json` and any file you edited are kept.
  Add `"removeData": true` only if you also want `journal.json` moved to Sulla Files Trash.

## 6. Publishing (maintainers, later)

Run this **once Marketplace Files support is live in Sulla Cloud**. Not before.

`marketplace/publish` exports the Files item from the publisher's Sulla Files, and the agent
and workflow from the publisher's local definitions. So publish **only from a profile whose
local copies are exactly this package**:

1. `Dashboards/morning-report/` holds everything from `files/Dashboards/morning-report/`:
   the four app files plus `collector/generate_morning_report.py` (and optionally
   `collector/test_projects_collector.py`, which is excluded from the bundle). It must include
   the **empty starter `journal.json`** (seed-only files are uploaded; a real journal here
   would ship someone's goals). No `data.json` is needed; it's excluded anyway.
2. The local `goal-coach` agent is `agents/goal-coach/config.yaml` + `prompt.md`.
3. The local `morning-report` workflow is `workflows/morning-report/workflow.yaml` (in
   `Use Cases/workflows/morning-report/`). Only its definition is published.

Never publish from a daily-use profile whose `Dashboards/morning-report/journal.json` holds
real entries.

Optional dry run with the same items:

```bash
sulla marketplace/validate - <<'JSON'
{"kind":"package","slug":"morning-report-goal-journal","items":[{"kind":"files","targetPath":"Dashboards/morning-report","seedOnly":["journal.json"],"exclude":["data.json","collector/test_projects_collector.py"]},{"kind":"agent","slug":"goal-coach"},{"kind":"workflow","slug":"morning-report"}]}
JSON
```

Publish:

```bash
sulla marketplace/publish - <<'JSON'
{"kind":"package","slug":"morning-report-goal-journal","title":"Morning Report & Goal Journal","version":"1.0.0","description":"A daily Morning Report dashboard plus a 12-week to daily Rule-of-3 Goal Journal with guided Morning and Evening check-ins coached by the goal-coach agent. All data stays in your own Sulla Files.","items":[{"kind":"files","targetPath":"Dashboards/morning-report","seedOnly":["journal.json"],"exclude":["data.json","collector/test_projects_collector.py"]},{"kind":"agent","slug":"goal-coach"},{"kind":"workflow","slug":"morning-report"}]}
JSON
```

The listing stays pending until a Marketplace admin approves it.
