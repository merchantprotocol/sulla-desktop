# Sulla Workflows service

GPL-2.0-or-later workflow engine and local Desktop manager/runner image. The Desktop manager runs schedules and launches local ephemeral runners; runners call Desktop tools through the scoped local capability API. `SULLA_WORKFLOW_ROLE=manager|runner` selects these two local process roles; there is no server product mode in this service.

The manager and runner use the shared `packages/workflow-engine` and `packages/runtime-protocol` packages. Remote workflow records remain supported by Desktop's UI and model; this service executes only workflows whose location is `desktop`.

## Four-hour schedules

`every-minutes` retains its existing 1–59 minute behavior and additionally accepts exactly 240 minutes (`0 */4 * * *`). It keeps each scheduler path's existing timezone resolution: the manager uses the configured timezone or UTC, the Desktop fallback uses the configured timezone or the system timezone, and catch-up continues to use the existing Desktop parser. Existing definitions, response contracts, dispatch and slot keys are unchanged. A local-time 240-minute schedule can have a 3- or 5-hour elapsed gap at a DST boundary; unsupported minute intervals are skipped with an actionable diagnostic.
