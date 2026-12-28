# Fresh-install verification harness

A throwaway test harness for this package. It is **not** part of the published bundle:
only `files/`, `agents/` and `workflows/` are referenced from `package.yaml`.

Every run installs the package into a new `mkdtemp` Files root. It never touches
`/mnt/sulla-files`, never needs Postgres, and never publishes anything.

```bash
cd examples/marketplace-packages/morning-report-goal-journal/tests
npm install          # jsdom, plus yaml + zod (the real FilesAppManifestParser needs them)
npm test             # Node 22+, python3 on PATH
```

`MRGJ_PACKAGE_DIR=<path>` points the harness at another copy of the package.
`MRGJ_REAL_GOALS_FILE=<json array>` adds extra strings for the S6 sweep. Keep that
file outside the repo; matches show up only as `[redacted goal text]`.

| Story | File | What it proves |
|-------|------|----------------|
| S1 | `s1-fresh-install.test.mjs` | The bundle goes through the real `FilesPublishSanitizer` and `FilesBundleValidator`. Install semantics are ported from `MarketplaceFilesInstallService`. Checks: files land at `Dashboards/morning-report/`, `data.json` is excluded, `journal.json` is the clean starter and is seedOnly across update, `overwrite`, uninstall and reinstall. |
| S2 | `s2-manifest.test.mjs` | `_sulla-app.yaml` passes the real `FilesAppManifestParser`. `package.yaml` items match the publish-tool input rules. Also covers placements, the agent config and prompt contract, and workflow graph integrity, and that the workflow's exec script is installed by a package `files` item. The real `BundlePreparer` drops `collector/test_projects_collector.py` and ships `collector/generate_morning_report.py`. |
| S3 | `s3-index-page.test.mjs` | `index.html` in JSDOM with a mocked `window.sullaApp`. Covers the empty state with no `data.json`, the starter Goal Progress, and the collector's `data.json` rendering. Zero errors allowed. |
| S4 | `s4-checkin-funnel.test.mjs` | Walks Morning stages 1→7 and the Evening flow against a scripted goal-coach that sends prompt.md fenced blocks. Checks that the journal is written through the bridge and survives a reload, and that the greeting includes a name only when `settings.displayName` is set. |
| S5 | `s5-collector.test.mjs` | `generate_morning_report.py` with `SULLA_FILES_ROOT=<temp>` and no Postgres exits 0. Its output passes the collector's own schema validator, and timezone and display name are honored. |
| S6 | `s6-personal-data.test.mjs` | Fails on any author or org name (including Merchant Protocol), email, phone number, `/Users/` path, or listed goal text in the shipped package files (`tests/` is not swept). |
| S7 | `s7-timezone.test.mjs` | With the process (browser) zone set to `America/New_York` and a UTC `data.json` (`timezoneSource: system`), `index.html` renders schedule times, tz label and date in the browser zone; first load adopts that zone into an empty `settings.timezone` without dropping other settings; a set `settings.timezone` is never overwritten; the collector writes top-level `timezoneSource` and reports the journal when `settings.timezone` is set. |

Every path the harness assumes lives in `lib/PackagePaths.mjs`. If the package layout moves, update it there.

`lib/repo-ts-resolver.mjs` lets Node (`--experimental-transform-types`) import the repo's
real TypeScript sources, so the harness doesn't re-implement those rules.
